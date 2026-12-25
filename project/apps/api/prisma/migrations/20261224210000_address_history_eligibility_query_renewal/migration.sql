-- FINAL R04 ADR-1 / ADR-2 / ADR-3. Yalnız ekler: mevcut satır güncellenmez, yeni alanın boş hâli "belirlenmedi" demektir.

-- AlterTable
ALTER TABLE "DebtorAddress" ADD COLUMN     "eligibilityBasis" TEXT,
ADD COLUMN     "eligibilityDecidedAt" TIMESTAMP(3),
ADD COLUMN     "eligibilityDecidedById" TEXT,
ADD COLUMN     "recordedOrigin" TEXT,
ADD COLUMN     "serviceEligibility" TEXT,
ADD COLUMN     "tk21_2Eligibility" TEXT;

-- AlterTable
ALTER TABLE "CaseDebtor" ADD COLUMN     "selectedAddressSource" TEXT;

-- AlterTable
ALTER TABLE "UyapQuery" ADD COLUMN     "renewsQueryId" TEXT;

-- CreateTable
CREATE TABLE "DebtorAddressHistory" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "debtorId" TEXT NOT NULL,
    "addressId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "verifiedAfter" BOOLEAN NOT NULL,
    "type" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "street" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "district" TEXT,
    "postalCode" TEXT,
    "country" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "verifiedSource" TEXT,
    "recordedOrigin" TEXT,
    "serviceEligibility" TEXT,
    "tk21_2Eligibility" TEXT,
    "eligibilityBasis" TEXT,
    "eligibilityDecidedById" TEXT,
    "eligibilityDecidedAt" TIMESTAMP(3),
    "actorUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DebtorAddressHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DebtorAddressHistory_tenantId_addressId_createdAt_idx" ON "DebtorAddressHistory"("tenantId", "addressId", "createdAt");

-- CreateIndex
CREATE INDEX "DebtorAddressHistory_debtorId_idx" ON "DebtorAddressHistory"("debtorId");

-- CreateIndex
CREATE UNIQUE INDEX "UyapQuery_renewsQueryId_key" ON "UyapQuery"("renewsQueryId");

-- AddForeignKey
ALTER TABLE "DebtorAddressHistory" ADD CONSTRAINT "DebtorAddressHistory_debtorId_fkey" FOREIGN KEY ("debtorId") REFERENCES "Debtor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UyapQuery" ADD CONSTRAINT "UyapQuery_renewsQueryId_fkey" FOREIGN KEY ("renewsQueryId") REFERENCES "UyapQuery"("id") ON DELETE SET NULL ON UPDATE CASCADE;
