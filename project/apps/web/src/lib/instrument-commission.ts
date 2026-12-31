/**
 * S25 — kambiyo komisyonu (TTK m.810/1-d çek, m.725/1-d senet). Oran üst sınırdır; komisyon ancak avukat isterse talep edilir ve
 * dosyaya kendi kalemi olarak, dayanağıyla gider.
 */
export type CommissionBasis = "KAMBIYO_SENEDI" | "DIGER";

const RATE = 0.003;

interface CommissionSource {
  kalemTuru?: string;
  bakiyeTutar?: number;
  vadeTarihi?: string;
  currency?: string;
  kambiyoKomisyonu?: boolean;
}

/**
 * İstenen kambiyo komisyonu, kuruşa yuvarlı; istenmemişse ya da kalem çek / senet değilse 0.
 *
 * <remarks>Çağrıldığı yerler: ProfessionalClaimItemForm.hesapla(), instrumentCommissionDue()</remarks>
 */
export function requestedInstrumentCommission(item: CommissionSource | null | undefined): number {
  if (!item?.kambiyoKomisyonu || !["CEK", "SENET"].includes(item.kalemTuru ?? "") || !(Number(item.bakiyeTutar) > 0)) return 0;
  return Math.round(Math.round(Number(item.bakiyeTutar) * 100) * RATE) / 100;
}

/**
 * Komisyonun dosyaya yazılacak alacak kalemi; istenmemişse null.
 *
 * <remarks>Çağrıldığı yerler: claimItemsToDues() → takip açılış sihirbazı</remarks>
 */
export function instrumentCommissionDue(item: CommissionSource | null | undefined, startDate: string) {
  const amount = requestedInstrumentCommission(item);
  if (!item || amount <= 0) return null;
  return {
    type: "KOMISYON" as const,
    description: item.kalemTuru === "CEK" ? "Çek komisyonu" : "Senet komisyonu",
    amount: amount.toFixed(2),
    dueDate: item.vadeTarihi || startDate,
    commissionBasis: "KAMBIYO_SENEDI" as const,
  };
}
