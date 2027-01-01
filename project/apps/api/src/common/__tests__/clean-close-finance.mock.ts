/**
 * Kapanışın mali engelinin (soru 49-A) okuduğu yüzey, engelsiz dosya için: tahsilat, bekletme ve kalem yok. Yalnız kapanışın BAŞKA bir
 * kuralını ölçen saf testler kullanır; engelin kendisi `case-close-finance-block` testinde gerçek veritabanıyla ölçülür.
 */
export const cleanCloseFinance = () => ({
  collection: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
  collectionOverpayment: { findFirst: jest.fn(async () => null) }, // sonuçlanmamış fazla ödeme yok
  ledgerEntry: { findMany: jest.fn(async () => []) },
  ledgerAllocation: { findFirst: jest.fn(async () => null) }, // iptal / feragat edilmiş kaleme sayılı ödeme yok
  collectionAllocationHold: { findMany: jest.fn(async () => []) },
  caseBalance: { findMany: jest.fn(async () => []) }, // avans hesabı yok
  claimItem: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
});
