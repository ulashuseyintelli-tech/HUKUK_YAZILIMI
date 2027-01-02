-- Soru 25-A: teminat ayri kayit turudur, odeme degildir. Yalniz yeni turler ve yeni tablo; mevcut satirlara dokunmaz.
CREATE TYPE "SecurityDepositBasis" AS ENUM ('STAY_OF_EXECUTION', 'PRECAUTIONARY_ATTACHMENT', 'OBJECTION_OR_LAWSUIT', 'OTHER');
CREATE TYPE "SecurityDepositForm" AS ENUM ('CASH', 'BANK_GUARANTEE_LETTER', 'OTHER');
CREATE TYPE "SecurityDepositStatus" AS ENUM ('HELD', 'RETURNED', 'PAID_TO_CREDITOR', 'CANCELLED');

CREATE TABLE "CaseSecurityDeposit" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "basis" "SecurityDepositBasis" NOT NULL,
    "form" "SecurityDepositForm" NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "depositedAt" DATE NOT NULL,
    "depositorName" TEXT NOT NULL,
    "heldBy" TEXT NOT NULL,
    "documentNo" TEXT,
    "notes" TEXT,
    "status" "SecurityDepositStatus" NOT NULL DEFAULT 'HELD',
    "closedAt" DATE,
    "closeReason" TEXT,
    "closedById" TEXT,
    "collectionId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CaseSecurityDeposit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CaseSecurityDeposit_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "CaseSecurityDeposit_close_complete" CHECK (
      ("status" = 'HELD' AND "closedAt" IS NULL AND "closeReason" IS NULL AND "closedById" IS NULL)
      OR ("status" <> 'HELD' AND "closedAt" IS NOT NULL AND "closeReason" IS NOT NULL AND "closedById" IS NOT NULL)
    ),
    -- Alacakliya odenen teminat ancak ayrica yazilmis gercek tahsilata baglanarak kapanir
    CONSTRAINT "CaseSecurityDeposit_paid_has_collection" CHECK (("status" = 'PAID_TO_CREDITOR') = ("collectionId" IS NOT NULL))
);

CREATE UNIQUE INDEX "CaseSecurityDeposit_collectionId_key" ON "CaseSecurityDeposit"("collectionId");
CREATE INDEX "CaseSecurityDeposit_tenantId_caseId_idx" ON "CaseSecurityDeposit"("tenantId", "caseId");
ALTER TABLE "CaseSecurityDeposit" ADD CONSTRAINT "CaseSecurityDeposit_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CaseSecurityDeposit" ADD CONSTRAINT "CaseSecurityDeposit_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
