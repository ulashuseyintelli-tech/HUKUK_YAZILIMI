/**
 * Kapanışın mali engelinin (soru 49-A) okuduğu yüzey, engelsiz dosya için: tahsilat, bekletme ve kalem yok. Yalnız kapanışın BAŞKA bir
 * kuralını ölçen saf testler kullanır; engelin kendisi `case-close-finance-block` testinde gerçek veritabanıyla ölçülür.
 */
export const cleanCloseFinance = () => ({
  collection: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
  collectionAllocationHold: { findMany: jest.fn(async () => []) },
  claimItem: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
});
