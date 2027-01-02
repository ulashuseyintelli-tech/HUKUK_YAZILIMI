import { Injectable, OnModuleInit, Logger, Inject, Optional, UnprocessableEntityException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { turkeyToday } from '../../common/turkey-calendar';
import { postageAmountOn } from '../tariff/postage-on';
import { enforcementAttorneyFee, type EnforcementAttorneyFee } from './attorney-fee-tariff';
import { collectionFeeEstimate, type CollectionFeeEstimate } from './collection-fee';
import { FEE_PROFILE_CASE_TYPE_BY_TAKIP_TURU } from './fee-case-type';
import { penaltyAmount, type PenaltyAmount } from './penalty-amount';
import type {
  ITariffRepository,
  Tariff,
  GeneratedFeeItem,
  FeeProfile,
  FeeProfileItem,
} from '@shared/types';

/**
 * Fee Engine Service
 * 
 * Sorumluluklar:
 * - Masraf hesaplama (açılış masrafları, tebligat, harçlar)
 * - Masraf profili yönetimi
 * 
 * NOT: Tarife YAML yönetimi bu modülün sorumluluğunda DEĞİL.
 * @see tariff - Tarife YAML yönetimi için tek kaynak
 * @see ARCHITECTURE.md - Source of Truth Matrix
 */

// Internal types (YAML format - snake_case)
interface InternalFeeProfile {
  applies_to_case_types: string[];
  tariff_year: number;
  fixed_fee_items: Array<{
    code: string;
    item_type: string;
    label: string;
    auto_add: boolean;
    formula?: { base: string; rate_from_tariff: string };
  }>;
  rate_fee_items: Array<{
    code: string;
    item_type: string;
    label: string;
    auto_add: boolean;
    formula?: { base: string; rate_from_tariff: string };
  }>;
  postage_policy: {
    default: string;
    allow: string[];
    auto_add: boolean;
    per_debtor?: boolean;
  };
}

// Injection token for TariffRepository
export const TARIFF_REPOSITORY = 'TARIFF_REPOSITORY';

@Injectable()
export class FeeEngineService implements OnModuleInit {
  private readonly logger = new Logger(FeeEngineService.name);
  private feeProfiles: Map<string, InternalFeeProfile> = new Map();

  constructor(
    @Optional() @Inject(TARIFF_REPOSITORY) private readonly tariffRepository?: ITariffRepository,
  ) {}

  async onModuleInit() {
    await this.loadFeeProfiles();
  }

  // ============================================
  // TARIFF ACCESS (via Repository or Fallback)
  // ============================================

  /** İstenen yılın tarifesi; yoksa null. Başka yılın harcı yerine konmaz (S42). */
  private getTariff(year?: number): Tariff | null {
    return this.tariffRepository?.getTariff(year ?? this.getCurrentTariffYear()) ?? null;
  }

  // ============================================
  // FEE PROFILES (YAML)
  // ============================================

  private async loadFeeProfiles(): Promise<void> {
    try {
      const possiblePaths = [
        path.join(process.cwd(), 'src/config/fee-profiles.yaml'),
        path.join(process.cwd(), 'dist/config/fee-profiles.yaml'),
        path.join(__dirname, '../../config/fee-profiles.yaml'),
      ];

      for (const configPath of possiblePaths) {
        if (fs.existsSync(configPath)) {
          const content = fs.readFileSync(configPath, 'utf8');
          const data = yaml.load(content) as Record<string, any>;
          
          for (const [key, profile] of Object.entries(data)) {
            if (key !== 'version' && key !== 'engine') {
              this.feeProfiles.set(key, profile as InternalFeeProfile);
            }
          }
          
          this.logger.log(`✅ ${this.feeProfiles.size} masraf profili yüklendi`);
          return;
        }
      }

      this.logger.warn('Masraf profili bulunamadı, varsayılan değerler kullanılacak');
      this.loadDefaultFeeProfiles();
    } catch (error) {
      this.logger.error('Masraf profilleri yüklenemedi:', error);
      this.loadDefaultFeeProfiles();
    }
  }

  private loadDefaultFeeProfiles(): void {
    this.feeProfiles.set('ILAMSIZ_OPENING', {
      applies_to_case_types: ['ILAMSIZ', 'KIRA', 'TAHLIYE'],
      tariff_year: 2025,
      fixed_fee_items: [
        { code: 'application_fee', item_type: 'FEE', label: 'Başvurma Harcı', auto_add: true },
        { code: 'poa_copy_fee', item_type: 'FEE', label: 'Vekalet Suret Harcı', auto_add: true },
        { code: 'bar_stamp_fee', item_type: 'STAMP', label: 'Vekalet Pulu', auto_add: true },
      ],
      rate_fee_items: [
        { code: 'ilamsiz_pesin_harc', item_type: 'FEE', label: 'Peşin Harç', auto_add: true, formula: { base: 'principal_plus_interest', rate_from_tariff: 'ilamsiz_pesin_harc' } },
      ],
      postage_policy: { default: 'NORMAL', allow: ['UETS', 'NORMAL', 'FAST'], auto_add: true, per_debtor: true },
    });

    this.feeProfiles.set('KAMBIYO_OPENING', {
      applies_to_case_types: ['KAMBIYO'],
      tariff_year: 2025,
      fixed_fee_items: [
        { code: 'application_fee', item_type: 'FEE', label: 'Başvurma Harcı', auto_add: true },
        { code: 'poa_copy_fee', item_type: 'FEE', label: 'Vekalet Suret Harcı', auto_add: true },
        { code: 'bar_stamp_fee', item_type: 'STAMP', label: 'Vekalet Pulu', auto_add: true },
      ],
      rate_fee_items: [
        { code: 'kambiyo_pesin_harc', item_type: 'FEE', label: 'Peşin Harç', auto_add: true, formula: { base: 'principal_plus_interest', rate_from_tariff: 'kambiyo_pesin_harc' } },
      ],
      postage_policy: { default: 'NORMAL', allow: ['UETS', 'NORMAL', 'FAST'], auto_add: true, per_debtor: true },
    });

    this.feeProfiles.set('ILAMLI_OPENING', {
      applies_to_case_types: ['ILAMLI'],
      tariff_year: 2025,
      fixed_fee_items: [
        { code: 'application_fee', item_type: 'FEE', label: 'Başvurma Harcı', auto_add: true },
        { code: 'poa_copy_fee', item_type: 'FEE', label: 'Vekalet Suret Harcı', auto_add: true },
        { code: 'bar_stamp_fee', item_type: 'STAMP', label: 'Vekalet Pulu', auto_add: true },
      ],
      rate_fee_items: [],
      postage_policy: { default: 'UETS', allow: ['UETS', 'NORMAL', 'FAST'], auto_add: true, per_debtor: true },
    });
  }

  // ============================================
  // ANA FONKSİYONLAR
  // ============================================

  /**
   * Takip türüne göre açılış masraflarını hesapla
   *
   * Cagrildigi yerler:
   * - FeeEngineController.calculateOpeningFees() / calculate() (POST /fee-engine/calculate-opening-fees, /calculate)
   * Tarife ya da gerekli kalemi yoksa ya da takip türünün masraf profili yoksa reddeder (422): eksik kalemle toplam, profilsiz türde 0 vermez.
   */
  calculateOpeningFees(
    caseType: string,
    principalAmount: number,
    accruedInterest: number = 0,
    debtorCount: number = 1,
    postageType: string = 'NORMAL',
    tariffYear?: number,
  ): GeneratedFeeItem[] {
    const calculation = this.calculateOpeningFeesDetailed(
      caseType,
      principalAmount,
      accruedInterest,
      debtorCount,
      postageType,
      tariffYear,
    );
    if (!calculation.tariffFound || calculation.missingTariffCodes.length > 0) {
      throw new UnprocessableEntityException({
        code: calculation.tariffFound ? 'TARIFF_ITEM_MISSING' : 'TARIFF_NOT_FOUND',
        message: 'Bu yılın tarifesinde gerekli harç ya da gider kayıtlı değil; masraflar hesaplanamadı.',
      });
    }
    if (!calculation.profileFound) {
      const { error } = this.resolveFeeCaseType(undefined, caseType) as { error: { code: string; message: string } };
      throw new UnprocessableEntityException(error);
    }
    return calculation.items;
  }

  /**
   * Açılış masrafları + HESAPLANAMAYAN kalemlerin dökümü.
   *
   * `missingTariffCodes`: profilin istediği ama tarifede HİÇ bulunmayan kalem kodları (tarifede var olup bu takip türüne
   * uygulanmayan kalem EKSİK DEĞİLDİR: o gerçek 0'dır). Bu ayrım, "eksik bilgi → 0" kestirmesini önler.
   *
   * Cagrildigi yerler:
   * - FeeEngineService.calculateOpeningFees() (yalnız items)
   * - FeeEngineService.previewCalculation() (items + missingTariffCodes)
   */
  calculateOpeningFeesDetailed(
    caseType: string,
    principalAmount: number,
    accruedInterest: number = 0,
    debtorCount: number = 1,
    postageType: string = 'NORMAL',
    tariffYear?: number,
    gun?: string,
  ): OpeningFeesCalculation {
    const tariff = this.getTariff(tariffYear);
    if (!tariff) {
      this.logger.warn('Tarife bulunamadı');
      return { items: [], missingTariffCodes: [], tariffFound: false, profileFound: false };
    }

    const items: GeneratedFeeItem[] = [];
    const missingTariffCodes: string[] = [];
    const profile = this.findProfileForCaseType(caseType);
    
    if (!profile) {
      this.logger.warn(`Masraf profili bulunamadı: ${caseType}`);
      return { items, missingTariffCodes, tariffFound: true, profileFound: false };
    }

    // 1. Sabit harçlar
    for (const feeItem of profile.fixed_fee_items) {
      if (!feeItem.auto_add) continue;
      
      const tariffFee = tariff.fixedFees[feeItem.code];
      if (!tariffFee) {
        missingTariffCodes.push(feeItem.code);
        continue;
      }
      if (tariffFee.appliesTo.includes(caseType)) {
        items.push({
          type: feeItem.item_type,
          label: feeItem.label,
          amount: tariffFee.amount,
          currency: 'TRY',
          isAutoGenerated: true,
          tariffCode: feeItem.code,
        });
      }
    }

    // 2. Nispi harçlar
    for (const feeItem of profile.rate_fee_items) {
      if (!feeItem.auto_add) continue;
      
      const tariffFee = tariff.rateFees[feeItem.code];
      if (!tariffFee) {
        missingTariffCodes.push(feeItem.code);
        continue;
      }
      if (!tariffFee.appliesTo.includes(caseType)) {
        // Profil bu harcı istiyor, tarife metni bu takip türünü saymıyor: tarife eski demektir, harç 0 yazılmaz
        missingTariffCodes.push(feeItem.code);
      } else {
        // Asgari / azami tutar uygulanmaz: peşin harç binde beştir, kanunda alt ve üst sınırı yoktur (492 s. Kanun m.29)
        const amount = (principalAmount + accruedInterest) * tariffFee.rate;

        items.push({
          type: feeItem.item_type,
          label: feeItem.label,
          amount: Math.round(amount * 100) / 100,
          currency: 'TRY',
          description: `%${(tariffFee.rate * 100).toFixed(2)} oranında`,
          isAutoGenerated: true,
          tariffCode: feeItem.code,
        });
      }
    }

    // 3. Tebligat gideri
    if (profile.postage_policy.auto_add) {
      const postage = tariff.postage[postageType] || tariff.postage[profile.postage_policy.default];
      const amount = postageAmountOn(postage, gun ?? this.postageDayOf(tariff.year));
      if (!postage || !amount) {
        // Tarifede tebligat ücreti yok / tutarsız: gider hesaplanamıyor (gerçek 0 değil)
        missingTariffCodes.push(`postage.${tariff.postage[postageType] ? postageType : profile.postage_policy.default}`);
      } else {
        const count = profile.postage_policy.per_debtor ? debtorCount : 1;
        items.push({
          type: 'POSTAGE',
          label: postage.label,
          amount: amount * count,
          currency: 'TRY',
          description: count > 1 ? `${count} borçlu için` : undefined,
          isAutoGenerated: true,
          tariffCode: postageType,
        });
      }
    }

    return { items, missingTariffCodes, tariffFound: true, profileFound: true };
  }

  /**
   * Önizleme isteğinin takip türünü masraf profilinin takip türüne çevirir.
   *
   * Öncelik: `takipTuruCode` (lookup kodu, `fee-case-type.ts` eşlemesi) → yoksa `caseType` (doğrudan profil kodu; yalnız
   * masraf profili OLAN değer). Hiçbiri çözülemezse HATA döner: bilinmeyen kod sessizce "harç yok" sayılmaz.
   *
   * Cagrildigi yerler:
   * - FeeEngineService.previewCalculation()
   */
  resolveFeeCaseType(
    takipTuruCode?: string,
    caseType?: string,
  ): { caseType: string } | { error: { code: string; message: string } } {
    const code = String(takipTuruCode ?? '').trim();
    if (code) {
      const mapped = FEE_PROFILE_CASE_TYPE_BY_TAKIP_TURU[code];
      if (mapped && this.findProfileForCaseType(mapped)) return { caseType: mapped };
      return {
        error: {
          code: 'CASE_TYPE_UNRESOLVED',
          message: 'Bu takip türü için masraf profili tanımlı değil; masraflar hesaplanamadı.',
        },
      };
    }

    const direct = String(caseType ?? '').trim();
    if (direct && this.findProfileForCaseType(direct)) return { caseType: direct };

    return {
      error: {
        code: 'CASE_TYPE_UNRESOLVED',
        message: direct
          ? 'Takip türü masraf profiliyle eşleşmedi; masraflar hesaplanamadı.'
          : 'Takip türü belirtilmedi; masraflar hesaplanamadı.',
      },
    };
  }

  /**
   * Doğrudan hesap uçlarının takip türü: takip türü kodu (ILAMSIZ_GENEL …) masraf profiline çevrilir, profil kodu aynen geçer.
   * Çözülemeyen değer olduğu gibi döner; hesap onu 422 ile reddeder.
   *
   * <remarks>Çağrıldığı yerler: FeeEngineController.calculateOpeningFees() / calculate()</remarks>
   */
  feeCaseTypeFrom(value?: string): string {
    const code = String(value ?? '').trim();
    return FEE_PROFILE_CASE_TYPE_BY_TAKIP_TURU[code] ?? code;
  }

  private findProfileForCaseType(caseType: string): InternalFeeProfile | null {
    for (const [, profile] of this.feeProfiles) {
      if (profile.applies_to_case_types.includes(caseType)) {
        return profile;
      }
    }
    return null;
  }

  /** Yılın tarifesi; yoksa 422. Tutar yerine 0 verilmez. Callers: getPostageAmount(), calculatePenaltyDetailed(), getPostageTypes(). */
  private requireTariff(tariffYear?: number): Tariff {
    const tariff = this.getTariff(tariffYear);
    if (tariff) return tariff;
    throw new UnprocessableEntityException({
      code: 'TARIFF_NOT_FOUND',
      message: `${tariffYear ?? this.getCurrentTariffYear()} yılı harç ve masraf tarifesi kayıtlı değil; tutar hesaplanamadı. Büronun mali yetkilisi yılın tarifesini onaylamalıdır.`,
    });
  }

  private tariffItemMissing(label: string): UnprocessableEntityException {
    return new UnprocessableEntityException({ code: 'TARIFF_ITEM_MISSING', message: `Yılın tarifesinde ${label} kayıtlı değil; tutar hesaplanamadı.` });
  }

  /**
   * Tebligat ücretini getir; tarifede tutar yoksa hata verir, 0 dönmez.
   *
   * <remarks>Çağrıldığı yerler: ürün kodunda çağıran yok (yalnız birim sınaması)</remarks>
   */
  getPostageAmount(postageType: string, tariffYear?: number): number {
    const tariff = this.requireTariff(tariffYear);
    const amount = postageAmountOn(tariff.postage[postageType], this.postageDayOf(tariff.year));
    if (amount == null) throw this.tariffItemMissing('bu tebligat türünün ücreti');
    return amount;
  }

  /** Gün verilmeyen soruda ücretin günü: içinde bulunulan yılda bugün, geçmiş yılda yılın son günü. Caller: tebligat ücreti okuyan yollar. */
  private postageDayOf(tariffYear: number): string {
    return tariffYear === this.getCurrentTariffYear() ? turkeyToday() : `${tariffYear}-12-31`;
  }

  /**
   * Ceza/tazminat tutarı; tarife, ceza kalemi ya da oran yoksa hata verir, 0 dönmez.
   *
   * <remarks>Çağrıldığı yerler: ürün kodunda çağıran yok (yalnız birim sınaması); uç calculatePenaltyDetailed() kullanır</remarks>
   */
  calculatePenalty(
    penaltyType: string,
    principalAmount: number,
    customRate?: number,
    tariffYear?: number,
  ): number {
    return this.calculatePenaltyDetailed(penaltyType, principalAmount, customRate, tariffYear).amount;
  }

  /**
   * Ceza/tazminat tutarı ve gerçekten uygulanan oran.
   *
   * <remarks>Çağrıldığı yerler: FeeEngineController.calculatePenalty() → POST /fee-engine/calculate-penalty; calculatePenalty()</remarks>
   */
  calculatePenaltyDetailed(penaltyType: string, principalAmount: number, customRate?: number, tariffYear?: number): PenaltyAmount {
    const penalty = this.requireTariff(tariffYear).penalties?.[penaltyType];
    if (!penalty) throw this.tariffItemMissing('bu ceza türü');
    return penaltyAmount(principalAmount, customRate, penalty, () => this.tariffItemMissing('bu ceza türünün oranı'));
  }

  /**
   * Mevcut tarife yılını getir
   */
  getCurrentTariffYear(): number {
    return Number(turkeyToday().slice(0, 4));
  }

  /**
   * Tüm tebligat türlerini getir
   */
  getPostageTypes(tariffYear?: number): Array<{ code: string; label: string; amount: number | null }> {
    const tariff = this.requireTariff(tariffYear);

    return Object.entries(tariff.postage).map(([code, data]) => ({
      code,
      label: data.label,
      amount: postageAmountOn(data, this.postageDayOf(tariff.year)),
    }));
  }

  /**
   * Profil için izin verilen tebligat türlerini getir
   */
  getAllowedPostageTypes(caseType: string): string[] {
    const profile = this.findProfileForCaseType(caseType);
    return profile?.postage_policy.allow || ['NORMAL'];
  }

  /**
   * Toplam masraf hesapla
   */
  calculateTotalFees(items: GeneratedFeeItem[]): number {
    return items.reduce((sum, item) => sum + item.amount, 0);
  }

  // ============================================
  // PREVIEW CALCULATION (Phase 3.1 - Tek Kaynak)
  // ============================================

  /**
   * Preview hesaplama - aynı matematik, daha az bürokrasi
   * 
   * calculateOpeningFees() ile AYNI:
   * - Tariff lookup
   * - Fee calculation
   * - Breakdown
   * 
   * calculateOpeningFees() ile FARKLI:
   * - NO audit log
   * - Simplified response format
   * - HESAPLANAMAYAN durum HATA döner, sessiz 0 DEĞİL (REC-FEE-003): takip türü çözülemedi (`CASE_TYPE_UNRESOLVED`),
   *   tarife yok (`TARIFF_NOT_FOUND`), profil yok (`FEE_PROFILE_NOT_FOUND`), tarifede gerekli kalem yok
   *   (`TARIFF_ITEM_MISSING`). Tarifede olup bu takip türüne UYGULANMAYAN kalem (ör. ilamlıda peşin harç) gerçek 0'dır.
   * - Dosya gideri tarifenin `file_expense` kaleminden gelir ve `estimatedFees`'e DAHİLDİR (satırlar toplamla tutar).
   *
   * Takip türü: `takipTuruCode` (lookup kodu) tercih edilir, yoksa `caseType` (doğrudan profil kodu). İkisi de verilmezse
   * eski sözleşmedeki varsayılan (`ILAMSIZ`) kullanılır: yalnız `calc-preview` bunu bildirmeyerek çağırır; sihirbaz yolu
   * (`FeeEngineController.preview`) `requireCaseType: true` verir ve takip türü yoksa "hesaplanamadı" alır.
   *
   * Cagrildigi yerler:
   * - FeeEngineController.preview() -> POST /fee-engine/preview (sihirbaz "Hesap Özeti")
   * - CalcPreviewService (calc-preview, `caseType` opsiyonel)
   *
   * @see docs/single-source-of-truth-architecture.md - Phase 3.1
   */
  previewCalculation(params: {
    principalAmount: number;
    accruedInterest?: number;
    takipTuruCode?: string;
    caseType?: string;
    debtorCount?: number;
    postageType?: string;
    tariffYear?: number;
    /** Takip günü: harç, pul ve tebligat bu günün tarifesinden okunur. Verilmezse bugün. */
    takipTarihi?: string;
    /** Hesap günü: vekâlet ücreti tarifesi bu güne göre seçilir (AAÜT m.21). Verilmezse bugün. */
    hesapTarihi?: string;
    /** Asıl alacak; verilmezse `principalAmount` (takip miktarının faiz dışındaki kısmı). */
    asilAlacak?: number;
    /** true: takip türü verilmemişse eski varsayılana (ILAMSIZ) DÜŞÜLMEZ, "hesaplanamadı" döner (sihirbaz yolu). */
    requireCaseType?: boolean;
  }): FeePreviewResult {
    const {
      principalAmount,
      accruedInterest = 0,
      takipTuruCode,
      debtorCount = 1,
      postageType = 'NORMAL',
      tariffYear,
    } = params;
    const hasCaseTypeInput = Boolean(String(takipTuruCode ?? '').trim() || String(params.caseType ?? '').trim());

    const year = tariffYear ?? (params.takipTarihi ? Number(params.takipTarihi.slice(0, 4)) : this.getCurrentTariffYear());

    // Vekâlet ücreti ayrı tarifededir (AAÜT); harç / masraf hesaplanamasa bile hata yanıtında `partial` olarak taşınır.
    const takipMiktari = Number(principalAmount) + Number(accruedInterest);
    const attorneyFee = enforcementAttorneyFee({
      gun: params.hesapTarihi ?? turkeyToday(),
      takipMiktari,
      asilAlacak: Number(params.asilAlacak ?? principalAmount),
      tahliye: FEE_PROFILE_CASE_TYPE_BY_TAKIP_TURU[String(takipTuruCode ?? '').trim()] === 'TAHLIYE' || params.caseType === 'TAHLIYE',
    });
    const partial = { estimatedAttorneyFee: attorneyFee.hesaplandi ? attorneyFee.tutar : null, attorneyFee };

    // 1. Get tariff
    const tariff = this.getTariff(year);
    if (!tariff) {
      return {
        success: false,
        partial,
        error: {
          code: 'TARIFF_NOT_FOUND',
          message: `Tarife bulunamadı (${year}); masraflar hesaplanamadı.`,
        },
      };
    }

    // 2. Takip türü → masraf profili (bilinmeyen takip türü sessiz 0 değil, hata)
    const resolved = hasCaseTypeInput || params.requireCaseType
      ? this.resolveFeeCaseType(takipTuruCode, params.caseType)
      : { caseType: 'ILAMSIZ' };
    if ('error' in resolved) {
      return { success: false, partial, error: resolved.error };
    }
    const caseType = resolved.caseType;

    // 3. Calculate fees using real engine
    const calculation = this.calculateOpeningFeesDetailed(
      caseType,
      principalAmount,
      accruedInterest,
      debtorCount,
      postageType,
      year,
      params.takipTarihi,
    );
    if (!calculation.profileFound) {
      return {
        success: false,
        partial,
        error: { code: 'FEE_PROFILE_NOT_FOUND', message: 'Bu takip türü için masraf profili bulunamadı; masraflar hesaplanamadı.' },
      };
    }
    const feeItems = calculation.items;

    // 4. Dosya gideri: tarifenin `file_expense` kalemi (profilde değil; önizlemede satır olarak gösterilir)
    const missingTariffCodes = [...calculation.missingTariffCodes];
    const fileExpense = tariff.fixedFees['file_expense'];
    let dosyaGideri = 0;
    if (!fileExpense) {
      missingTariffCodes.push('file_expense');
    } else if (fileExpense.appliesTo.includes(caseType)) {
      dosyaGideri = fileExpense.amount;
    }
    if (missingTariffCodes.length > 0) {
      // Dahili tarife kodları kullanıcıya gösterilmez (günlükte kalır); kullanıcı metni Türkçe ve kod içermez
      this.logger.warn(`Önizleme: tarifede gerekli kalem yok (${missingTariffCodes.join(', ')})`);
      return {
        success: false,
        partial,
        error: {
          code: 'TARIFF_ITEM_MISSING',
          message: 'Tarifede gerekli masraf kalemi tanımlı değil; masraflar hesaplanamadı.',
        },
      };
    }

    // 5. Build breakdown
    const breakdown = this.buildPreviewBreakdown(feeItems, dosyaGideri);

    // 6. Total fees (satırların toplamı: dosya gideri dahil)
    const estimatedFees = Math.round((this.calculateTotalFees(feeItems) + dosyaGideri) * 100) / 100;

    return {
      success: true,
      data: {
        estimatedFees,
        ...partial,
        tahsilHarci: collectionFeeEstimate(takipMiktari, breakdown.pesinHarc),
        tariffYear: tariff.year,
        breakdown,
        itemCount: feeItems.length + (dosyaGideri > 0 ? 1 : 0),
      },
      versions: {
        tariffVersion: `${tariff.year}.${tariff.version}`,
        tariffYear: tariff.year,
      },
    };
  }

  /**
   * Preview için breakdown oluştur
   *
   * Kodlar `calculateOpeningFeesDetailed()`in ürettiği kodlardır (`tariffCode`): denetleyicide ikinci bir kod listesi YOK.
   */
  private buildPreviewBreakdown(items: GeneratedFeeItem[], dosyaGideri: number): FeePreviewBreakdown {
    const findAmount = (code: string): number => {
      const item = items.find(i => i.tariffCode === code);
      return item?.amount || 0;
    };

    return {
      basvurmaHarci: findAmount('application_fee'),
      vekaletHarci: findAmount('poa_copy_fee'),
      pesinHarc: findAmount('ilamsiz_pesin_harc') || findAmount('kambiyo_pesin_harc'),
      dosyaGideri,
      tebligatGideri: items.find(i => i.type === 'POSTAGE')?.amount || 0,
      vekaletPulu: findAmount('bar_stamp_fee'),
    };
  }

  /**
   * Dosya hesap özetinin harç, masraf ve vekâlet ücreti satırları. Harç takip gününün, vekâlet ücreti hesap gününün
   * tarifesinden okunur. Bulunmayan kalem null'dır; diğer satırlar görünür kalır, toplam eksik kalemle yazılmaz.
   *
   * <remarks>Çağrıldığı yerler: CaseService.enforcementCostFields() → GET /cases/:id/calculation-summary</remarks>
   */
  enforcementCosts(input: {
    caseType: string;
    /** Takip miktarı; motor hesaplayamadıysa null: orana bağlı satırlar da hesaplanmaz. */
    takipMiktari: number | null;
    asilAlacak: number;
    debtorCount: number;
    takipTarihi: string;
    hesapTarihi: string;
  }): EnforcementCosts {
    const { caseType, takipMiktari, asilAlacak, debtorCount, takipTarihi, hesapTarihi } = input;
    const year = Number(takipTarihi.slice(0, 4));
    const tariff = this.getTariff(year);
    const opening = this.calculateOpeningFeesDetailed(caseType, takipMiktari ?? 0, 0, debtorCount, 'NORMAL', year, takipTarihi);
    const usable = opening.tariffFound && opening.profileFound;
    const missing = (code: string) => !usable || opening.missingTariffCodes.includes(code);
    const fixed = (code: string) => (missing(code) ? null : opening.items.find((item) => item.tariffCode === code)?.amount ?? 0);
    const rate = opening.missingTariffCodes.some((code) => code.endsWith('_pesin_harc'));
    const postage = opening.missingTariffCodes.some((code) => code.startsWith('postage.'));
    const file = tariff?.fixedFees['file_expense'];

    const lines = {
      basvurmaHarci: fixed('application_fee'),
      vekaletHarci: fixed('poa_copy_fee'),
      pesinHarc: !usable || rate || takipMiktari === null ? null : opening.items.find((item) => item.tariffCode?.endsWith('_pesin_harc'))?.amount ?? 0,
      dosyaGideri: !usable || !file ? null : file.appliesTo.includes(caseType) ? file.amount : 0,
      tebligatGideri: !usable || postage ? null : opening.items.find((item) => item.type === 'POSTAGE')?.amount ?? 0,
      vekaletPulu: fixed('bar_stamp_fee'),
    };
    const amounts = Object.values(lines);
    const icraMasraflari = amounts.some((amount) => amount === null)
      ? null
      : Math.round(amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0) * 100) / 100;
    const attorneyFee = takipMiktari === null
      ? null
      : enforcementAttorneyFee({ gun: hesapTarihi, takipMiktari, asilAlacak, tahliye: caseType === 'TAHLIYE' });

    const nedenler: string[] = [];
    if (!opening.tariffFound) nedenler.push(`${year} yılı harç tarifesi kayıtlı değil; harç ve masraflar hesaplanamadı.`);
    else if (!opening.profileFound) nedenler.push('Bu takip türü için masraf profili tanımlı değil; masraflar hesaplanamadı.');
    else if (takipMiktari !== null && icraMasraflari === null) nedenler.push('Takip günü için bazı harç ya da giderlerin tarifesi kayıtlı değil; bu satırlar ve toplam hesaplanamadı.');
    if (takipMiktari === null) nedenler.push('Takip tutarı TL olarak hesaplanamadığı için peşin harç, tahsil harcı ve vekâlet ücreti hesaplanamadı.');
    if (attorneyFee && !attorneyFee.hesaplandi) nedenler.push(attorneyFee.neden);

    return {
      ...lines,
      icraMasraflari,
      vekaletUcreti: attorneyFee?.hesaplandi ? attorneyFee.tutar : null,
      attorneyFee,
      tahsilHarci: takipMiktari === null || lines.pesinHarc === null ? null : collectionFeeEstimate(takipMiktari, lines.pesinHarc),
      nedenler,
    };
  }
}

// ============================================
// PREVIEW RESULT TYPES
// ============================================

/** Vekâlet ücreti ve dayanağı; `null` hesaplanamadı demektir (neden `attorneyFee.neden`). */
export interface FeePreviewAttorneyFee {
  estimatedAttorneyFee: number | null;
  attorneyFee: EnforcementAttorneyFee;
}

/** Dosya hesap özetinin tarife satırları. `null`: hesaplanamadı (sıfır değildir). */
export interface EnforcementCosts {
  basvurmaHarci: number | null;
  vekaletHarci: number | null;
  pesinHarc: number | null;
  dosyaGideri: number | null;
  tebligatGideri: number | null;
  vekaletPulu: number | null;
  icraMasraflari: number | null;
  vekaletUcreti: number | null;
  attorneyFee: EnforcementAttorneyFee | null;
  tahsilHarci: CollectionFeeEstimate | null;
  /** Hesaplanamayan satırların kullanıcıya gösterilecek nedenleri. */
  nedenler: string[];
}

/** `calculateOpeningFeesDetailed` sonucu: kalemler + tarifede bulunamayan kalem kodları (gerçek 0'dan AYRI). */
export interface OpeningFeesCalculation {
  items: GeneratedFeeItem[];
  missingTariffCodes: string[];
  tariffFound: boolean;
  profileFound: boolean;
}

export interface FeePreviewBreakdown {
  basvurmaHarci: number;
  vekaletHarci: number;
  pesinHarc: number;
  dosyaGideri: number;
  tebligatGideri: number;
  vekaletPulu: number;
}

export interface FeePreviewResult {
  success: boolean;
  /** Masraf hesaplanamadığında (success:false) yine de hesaplanabilen kısım: vekâlet ücreti ayrı tarifededir. */
  partial?: FeePreviewAttorneyFee;
  data?: FeePreviewAttorneyFee & {
    estimatedFees: number;
    tahsilHarci: CollectionFeeEstimate;
    tariffYear: number;
    breakdown: FeePreviewBreakdown;
    itemCount: number;
  };
  error?: {
    code: string;
    message: string;
  };
  versions?: {
    tariffVersion: string;
    tariffYear: number;
  };
}
