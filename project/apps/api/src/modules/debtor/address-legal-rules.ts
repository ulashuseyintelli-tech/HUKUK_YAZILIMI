import { AddressType, LegalPriority } from "@prisma/client";

/** Adres türünün TK 21/2 adaylığı ve tebligat sırası (FINAL R04 §3; tek tanım yeri). Yeni tür sınıflanmadan derlenmez. */
const TYPE_RULES: Record<AddressType, { canApply21_2: boolean; legalPriority: LegalPriority }> = {
  MERNIS: { canApply21_2: true, legalPriority: "HIGH" },
  LEGAL_CENTER: { canApply21_2: true, legalPriority: "HIGH" },
  DECLARED: { canApply21_2: false, legalPriority: "MEDIUM" },
  BUSINESS_HQ: { canApply21_2: false, legalPriority: "MEDIUM" },
  BUSINESS_BRANCH: { canApply21_2: false, legalPriority: "LOW" },
  KEP: { canApply21_2: false, legalPriority: "LOW" },
};

/** Satıra yazılan türe bağlı sütunlar: türü yazan her yol bunları da yazar. */
export const typeDerivedFields = (type: AddressType) => TYPE_RULES[type];
