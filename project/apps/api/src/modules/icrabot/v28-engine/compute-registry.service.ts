/**
 * v28 Compute Registry Service
 * 
 * Hesaplama motorlarını yöneten registry.
 * Python v28_engine_runner/engine_v28/engine_runner/compute_registry.py'den port edildi.
 * 
 * Mevcut Compute Engines:
 * - AssetValuation: Varlık değerleme (çağıranın verdiği değerlerle)
 * - SettlementCalculator: Sulh tutarı (çağıranın verdiği değerlerle)
 * - RiskScoring, RecoverySimulator, LienRankCalculator, DebtorBehaviorScore: gerçek hesabı yok; "hesaplanamadı" der.
 *
 * Hiçbir motor rastgele ya da varsayılan değerle mali / hukuki sonuç üretmez.
 */
import { turkeyToday } from '../../../common/turkey-calendar';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';

export const COMPUTE_UNAVAILABLE = 'COMPUTE_UNAVAILABLE';
/** 409: hesabın ya da girdisinin bulunmaması beklenen durumdur; hata günlüğüne sunucu hatası olarak yazılmaz. */
const computeUnavailable = (what: string, why: string) => new ConflictException({ code: COMPUTE_UNAVAILABLE, message: `${what} hesaplanamadı: ${why}` });
/** Beklenen "hesaplanamadı" reddinin iletisi; başka hatada undefined. */
export const computeUnavailableReason = (error: unknown): string | undefined => {
  const body = error instanceof ConflictException ? (error.getResponse() as { code?: string; message?: string }) : undefined;
  return body?.code === COMPUTE_UNAVAILABLE ? body.message : undefined;
};

/** Gerçek hesabı olmayan motorlar; eskiden rastgele sayı üretiyorlardı. */
const WITHOUT_SOURCE: Record<string, [string, string]> = {
  RiskScoring: ['Risk puanı', 'dosyanın gerçek verisine dayanan bir hesap tanımlı değil.'],
  RecoverySimulator: ['Tahsilat tahmini', 'dosyanın gerçek verisine dayanan bir hesap tanımlı değil.'],
  LienRankCalculator: ['Haciz sırası ve önceki borç', 'haciz kayıtları sorgulanmıyor. Sırayı ilgili sicilden ya da UYAP’tan kontrol edin.'],
  DebtorBehaviorScore: ['Borçlu davranış puanı', 'dosyanın gerçek verisine dayanan bir hesap tanımlı değil.'],
};
/** Girdi şablondan metin olarak da gelebilir; sayı değilse ya da eksikse hesap yapılmaz. */
const numberOf = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

export type ComputeFunction = (input: Record<string, any>) => Promise<Record<string, any>>;

@Injectable()
export class ComputeRegistryService {
  private readonly logger = new Logger(ComputeRegistryService.name);
  private readonly engines: Map<string, ComputeFunction> = new Map();

  constructor(private readonly prisma: PrismaService) {
    this.registerDefaultEngines();
  }

  /**
   * Compute engine'i register eder
   */
  register(name: string, fn: ComputeFunction): void {
    this.engines.set(name, fn);
    this.logger.log(`Compute engine registered: ${name}`);
  }

  /**
   * Compute engine'i çalıştırır
   */
  async run(name: string, input: Record<string, any>): Promise<Record<string, any>> {
    const engine = this.engines.get(name);
    if (!engine) {
      throw new Error(`Compute engine not registered: ${name}`);
    }

    this.logger.debug(`Running compute engine: ${name}`);
    const startTime = Date.now();
    
    try {
      const result = await engine(input);
      const duration = Date.now() - startTime;
      this.logger.debug(`Compute engine ${name} completed in ${duration}ms`);
      return result;
    } catch (error: any) {
      if (!computeUnavailableReason(error)) this.logger.error(`Compute engine ${name} failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * Kayıtlı engine'leri listeler
   */
  listEngines(): string[] {
    return Array.from(this.engines.keys());
  }

  /**
   * Varsayılan engine'leri register eder
   */
  private registerDefaultEngines(): void {
    for (const [name, [what, why]] of Object.entries(WITHOUT_SOURCE)) {
      this.register(name, async () => { throw computeUnavailable(what, why); });
    }

    // Asset Valuation Engine
    this.register('AssetValuation', async (input) => {
      const { assetType, assetDetails } = input;
      const need = (field: string, label: string): number => {
        const value = numberOf(assetDetails?.[field]);
        if (value === null) throw computeUnavailable('Varlık değeri', `${label} verilmedi.`);
        return value;
      };

      let estimatedValue = 0;
      let confidence = 'low';
      let method = 'market_comparison';

      switch (assetType) {
        case 'VEHICLE':
          // Araç değerleme
          const year = need('year', 'aracın model yılı');
          const basePrice = need('basePrice', 'aracın piyasa değeri');
          const depreciation = (Number(turkeyToday().slice(0, 4)) - year) * 0.1;
          estimatedValue = Math.floor(basePrice * (1 - Math.min(depreciation, 0.7)));
          confidence = 'medium';
          method = 'depreciation_model';
          break;

        case 'REAL_ESTATE':
          // Gayrimenkul değerleme
          estimatedValue = need('squareMeters', 'taşınmazın yüzölçümü') * need('pricePerSqm', 'metrekare fiyatı');
          method = 'caller_input'; // emsal satış araştırılmadı
          break;

        case 'BANK_ACCOUNT':
          // Banka hesabı
          estimatedValue = need('balance', 'hesap bakiyesi');
          method = 'caller_input'; // banka sorgulanmadı
          break;

        default:
          estimatedValue = need('estimatedValue', 'tahmini değer');
          method = 'manual_estimate';
      }

      return {
        estimatedValue,
        confidence,
        method,
        currency: 'TRY',
        valuationDate: new Date().toISOString(),
        modelVersion: 'valuation-v1.0',
      };
    });

    // Settlement Calculator
    this.register('SettlementCalculator', async (input) => {
      const { debtorBehavior } = input;
      const totalDebt = numberOf(input.totalDebt);
      const riskScore = numberOf(input.riskScore);
      if (totalDebt === null || riskScore === null || !debtorBehavior) {
        throw computeUnavailable('Sulh tutarı', 'toplam borç, risk puanı ya da borçlu davranışı verilmedi.');
      }

      // Sulh teklifi hesaplama
      const baseDiscount = 0.1; // %10 baz indirim
      const riskAdjustment = riskScore > 70 ? 0.15 : 0.05;
      const behaviorAdjustment = debtorBehavior === 'COOPERATIVE' ? 0.1 : 0;

      const totalDiscount = Math.min(baseDiscount + riskAdjustment + behaviorAdjustment, 0.4);
      const settlementAmount = Math.floor(totalDebt * (1 - totalDiscount));

      return {
        originalDebt: totalDebt,
        settlementAmount,
        discountRate: totalDiscount,
        discountAmount: totalDebt - settlementAmount,
        validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        installmentOptions: [
          { months: 1, amount: settlementAmount },
          { months: 3, amount: Math.floor(settlementAmount / 3) },
          { months: 6, amount: Math.floor(settlementAmount / 6) },
        ],
        calculatedAt: new Date().toISOString(),
      };
    });

    this.logger.log(`Registered ${this.engines.size} default compute engines`);
  }
}
