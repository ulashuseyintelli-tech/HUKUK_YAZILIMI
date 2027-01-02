/**
 * Task 1.2 - Domain Entities (Skeleton)
 * 
 * Kurallar:
 * - Davranış yok, sadece şekil
 * - Constructor validation var
 * - Hesaplama yok
 * - Sadece "taşıyıcı"
 */

import { z } from 'zod/v3';

// ═══════════════════════════════════════════════════════════════════════════
// INTEREST TYPE CODE
// ═══════════════════════════════════════════════════════════════════════════

// TEK KAYNAK: Enum burada tanımlı, tüm modüller buradan import etmeli
export enum InterestTypeCode {
  LEGAL_3095 = 'LEGAL_3095',
  COMMERCIAL_AVANS_3095_2_2 = 'COMMERCIAL_AVANS_3095_2_2',
  COMMERCIAL_FIXED = 'COMMERCIAL_FIXED',
  TTK_1530 = 'TTK_1530',
  CONTRACTUAL = 'CONTRACTUAL',
  MEVDUAT_TL_BANKALARCA = 'MEVDUAT_TL_BANKALARCA',
  MEVDUAT_USD_BANKALARCA = 'MEVDUAT_USD_BANKALARCA',
  MEVDUAT_EUR_BANKALARCA = 'MEVDUAT_EUR_BANKALARCA',
  MEVDUAT_TL_KAMU = 'MEVDUAT_TL_KAMU',
  MEVDUAT_USD_KAMU = 'MEVDUAT_USD_KAMU',
  MEVDUAT_EUR_KAMU = 'MEVDUAT_EUR_KAMU',
}

// ═══════════════════════════════════════════════════════════════════════════
// ANCILLARY TYPE (Fer'i Alacak)
// ═══════════════════════════════════════════════════════════════════════════

export enum AncillaryType {
  VEKALET_UCRETI = 'VEKALET_UCRETI',
  HARC = 'HARC',
  TEBLIGAT_MASRAFI = 'TEBLIGAT_MASRAFI',
  // İlamda hükmedilen yargılama gideri — masraf kademesi; TEBLIGAT_MASRAFI ile birleştirilmez.
  YARGILAMA_GIDERI = 'YARGILAMA_GIDERI',
  CEK_TAZMINATI = 'CEK_TAZMINATI',
  KOMISYON = 'KOMISYON',
  DIGER = 'DIGER',
}

// TBK 100 Allocation Order — P-0 (doc-27): MASRAF → FER'İ → FAİZ → ANAPARA.
// NOT: masraf/fer'i ayrımı DebtState'in costs vs ancillaries Map'inden gelir;
// bu düz liste yalnız dokümantasyon + sınıf-içi tie-breaker sırasıdır. DIGER
// kaynağına göre costs(masraf) veya ancillaries(fer'i) tarafında yer alır.
export const TBK100_ALLOCATION_ORDER: (AncillaryType | 'INTEREST' | 'PRINCIPAL')[] = [
  AncillaryType.HARC,
  AncillaryType.TEBLIGAT_MASRAFI,
  AncillaryType.YARGILAMA_GIDERI,
  AncillaryType.KOMISYON,
  AncillaryType.VEKALET_UCRETI,
  AncillaryType.CEK_TAZMINATI,
  AncillaryType.DIGER,
  'INTEREST',
  'PRINCIPAL',
];


// ═══════════════════════════════════════════════════════════════════════════
// ZOD SCHEMAS
// ═══════════════════════════════════════════════════════════════════════════

const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;

const InterestChoiceSchema = z.object({
  kind: z.enum(['TTK1530_AVANS', 'TBK_SINIR']),
  chosen: z.enum(['TTK_1530', 'AVANS', 'YAZILI_ORAN', 'SINIR_ORANI', 'KAYITLI_ORAN', 'KALEMDEKI_ORAN']),
  bothMerchants: z.boolean().nullable(),
  rateKind: z.enum(['AKDI', 'TEMERRUT']).nullable(),
  maxRatePercent: z.number().nullable(),
  measuredOn: z.string().regex(isoDateRegex).optional(),
  legalRatePercent: z.number().optional(),
  appliedRateSchedule: z.array(z.object({ kind: z.enum(['AKDI', 'TEMERRUT', 'DOVIZ_BANKA', 'MEVDUAT_BANKA']), annualRatePercent: z.number() })).optional(),
});

export const ClaimBucketSchema = z.object({
  id: z.string().min(1),
  amount: z.number().positive(),
  currency: z.enum(['TRY', 'USD', 'EUR', 'GBP', 'CHF']),
  startDate: z.string().regex(isoDateRegex, 'ISO date required (YYYY-MM-DD)'),
  interestType: z.nativeEnum(InterestTypeCode),
  dayCountBasis: z.union([z.literal(365), z.literal(360)]).default(365),
  priority: z.number().int().optional(),
  ibrazTarihi: z.string().regex(isoDateRegex).optional(),
  /** Mahsup sırasında (TBK 102) borcun vadesi: yazılı vade; yoksa, faiz başlangıcı takip ya da kur gününe alınmışsa asıl başlangıcı. */
  priorityDate: z.string().regex(isoDateRegex).optional(),
  vadeTarihi: z.string().regex(isoDateRegex).optional(),
  fixedRate: z.number().min(0).max(1).optional(),
  metadata: z.record(z.unknown()).optional(),
  /** Faizin bittiği gün (HARİÇ); boşsa hesap gününe kadar işler. */
  endDate: z.string().regex(isoDateRegex).optional(),
  /**
   * Faiz işlemeyen kova: bakiyeye ve mahsuba girer, segment ve oran üretmez. Değer nedendir (sessiz sıfır değil):
   * faiz istenmiyor / faizi hesap gününden sonra başlıyor / kayıtlı işlemiş faiz / fer'ide faiz dayanağı yok.
   */
  nonAccruing: z
    .enum(['NO_INTEREST_DECLARED', 'STARTS_AFTER_AS_OF', 'RECORDED_INTEREST', 'NO_INTEREST_BASIS'])
    .optional(),
  /** Alacağın hangi bölümü; verilmezse asıl alacak. `amount` o bölümün tutarıdır. */
  component: z.enum(['PRINCIPAL', 'COST', 'ANCILLARY', 'RECORDED_INTEREST']).optional(),
  /** COST / ANCILLARY kovasında tür. */
  componentCode: z.nativeEnum(AncillaryType).optional(),
  /** Bölümün borca girdiği gün; daha önceki ödeme bu bölüme mahsup edilmez. */
  bornOn: z.string().regex(isoDateRegex).optional(),
  /** Birden çok kayıtlı takip öncesi faizde mahsup sırası; defterin sırasıyla aynıdır. */
  sequence: z.number().int().nonnegative().optional(),
  /** Alacağa bağlı, kaynağı yazılı oran çizelgesi (kesir). Kural: calc-prep/rate-coverage.ts. */
  rateSchedule: z
    .array(
      z.object({
        id: z.string().min(1),
        kind: z.enum(['AKDI', 'TEMERRUT', 'DOVIZ_BANKA', 'MEVDUAT_BANKA']),
        validFrom: z.string().regex(isoDateRegex),
        validTo: z.string().regex(isoDateRegex).nullable().optional(),
        annualRate: z.number().positive(),
        source: z.string().min(1),
      }),
    )
    .optional(),
  /** TTK m.1530 koşul kaydı. Kural: calc-prep/ttk1530-terms.ts. */
  ttk1530: z
    .object({
      commercialEnterprises: z.literal(true),
      creditorPerformed: z.literal(true),
      subject: z.enum(['MAL', 'HIZMET', 'ESER']),
      basis: z.enum(['ODEME_SURESI', 'FATURA', 'TESLIM', 'KABUL']),
      basisDate: z.string().regex(isoDateRegex),
      sourceReference: z.string().min(1),
    })
    .optional(),
  /** Avukatın kayıtlı faiz seçimi. Kural: calc-prep/interest-choice.ts. */
  interestChoice: InterestChoiceSchema.extend({ limitChoice: InterestChoiceSchema.nullable().optional() }).optional(),
  // Strategy selection hint
  claimType: z.string().optional(), // e.g., 'CEK', 'BONO', 'POLICE', 'KIRA', etc.
  // PR-X1: cost-inclusive balance — masraf (costs) ve fer'i (ancillaries) slotları.
  // Opsiyonel/additive; verilmezse mevcut davranış (anapara+faiz). DebtState'e beslenir, TBK100 sırasına girer.
  costs: z.record(z.nativeEnum(AncillaryType), z.number().nonnegative()).optional(),
  ancillaries: z.record(z.nativeEnum(AncillaryType), z.number().nonnegative()).optional(),
});

export const SegmentSchema = z.object({
  claimBucketId: z.string().min(1),
  periodStart: z.string().regex(isoDateRegex),
  periodEnd: z.string().regex(isoDateRegex),
  days: z.number().int().nonnegative(),
  rate: z.number().min(0).max(1),
  rateId: z.string().min(1),
  /** Aynı oranla birleşen birden çok oran satırı varsa hepsi (ilki `rateId`). */
  rateIds: z.array(z.string().min(1)).optional(),
  rateSource: z.string(),
  principal: z.number().nonnegative(),
  segmentInterest: z.number().nonnegative(),
  phase: z.enum(['PRE_ENFORCEMENT', 'POST_ENFORCEMENT']).optional(),
  dayCountRule: z.string().optional(),
  /** Sözleşme çizelgesinden gelen oranın niteliği. */
  rateKind: z.enum(['AKDI', 'TEMERRUT']).optional(),
  /** Matrahın ait olduğu bölüm; yoksa asıl alacak. */
  component: z.enum(['PRINCIPAL', 'COST', 'ANCILLARY', 'RECORDED_INTEREST']).optional(),
  /** Bu döneme ait uyarılar (sade Türkçe). */
  warnings: z.array(z.string()).optional(),
});

export const PaymentSchema = z.object({
  id: z.string().min(1),
  date: z.string().regex(isoDateRegex),
  amount: z.number().positive(),
  currency: z.enum(['TRY', 'USD', 'EUR', 'GBP', 'CHF']),
  source: z.string().optional(),
  /** Mahsup kaydının yazıldığı an (ISO); aynı günkü ödemeler bu sırayla uygulanır. */
  recordedAt: z.string().optional(),
  /** TBK 101: borçlunun geçerli bildiriminin ya da makbuzun gösterdiği asıl alacak. */
  firstDebt: z.string().min(1).optional(),
  /** Ödeme yalnız bu borçlara (ve yazılıysa anaparanın bu kadarına) sayılmıştır; borçlunun sorumluluk sınırı. */
  appliesTo: z.object({
    claimIds: z.array(z.string().min(1)),
    principalLimits: z.record(z.number().nonnegative()).optional(),
    /** Masraf ve fer'i kaleminden bu ödemeyle en çok ne kadarı kapanabilir; ödeyenin sorumlu olmadığı kalemde 0. */
    feeLimits: z.record(z.number().nonnegative()).optional(),
    /** Kayıtlı takip öncesi faizden bu ödemeyle en çok ne kadarı kapanabilir; ödeyenin sorumlu olmadığı kayıtta 0. */
    interestLimits: z.record(z.number().nonnegative()).optional(),
  }).optional(),
  /** Bu ödemeden artan paranın defterde yazıldığı, günü ödemeden sonra olan masraf ve fer'iler. */
  laterFees: z.record(z.number().nonnegative()).optional(),
  /** Ödeyenin payını ya da tavanını aştığı için defterde hiçbir borca sayılmayan, fazla ödeme olarak tutulan tutar. */
  overpaid: z.number().nonnegative().optional(),
});

export const AllocationCategorySchema = z.object({
  category: z.union([
    z.nativeEnum(AncillaryType),
    z.literal('INTEREST'),
    z.literal('PRINCIPAL'),
  ]),
  label: z.string(),
  amountBefore: z.number().nonnegative(),
  amountAllocated: z.number().nonnegative(),
  amountAfter: z.number().nonnegative(),
});

export const AllocationStepSchema = z.object({
  paymentId: z.string().min(1),
  paymentDate: z.string().regex(isoDateRegex),
  paymentAmount: z.number().positive(),
  allocations: z.array(AllocationCategorySchema),
  remainingPayment: z.number().nonnegative(),
  newPrincipal: z.number().nonnegative(),
  claimBucketId: z.string(),
});

// ═══════════════════════════════════════════════════════════════════════════
// TYPE EXPORTS (Inferred from Zod)
// ═══════════════════════════════════════════════════════════════════════════

export type ClaimBucket = z.infer<typeof ClaimBucketSchema>;
export type Segment = z.infer<typeof SegmentSchema>;
export type Payment = z.infer<typeof PaymentSchema>;
export type AllocationCategory = z.infer<typeof AllocationCategorySchema>;
export type AllocationStep = z.infer<typeof AllocationStepSchema>;

// ═══════════════════════════════════════════════════════════════════════════
// VALIDATION HELPERS
// ═══════════════════════════════════════════════════════════════════════════

export function validateClaimBucket(data: unknown): ClaimBucket {
  return ClaimBucketSchema.parse(data);
}

export function validateSegment(data: unknown): Segment {
  return SegmentSchema.parse(data);
}

export function validatePayment(data: unknown): Payment {
  return PaymentSchema.parse(data);
}

export function validateAllocationStep(data: unknown): AllocationStep {
  return AllocationStepSchema.parse(data);
}
