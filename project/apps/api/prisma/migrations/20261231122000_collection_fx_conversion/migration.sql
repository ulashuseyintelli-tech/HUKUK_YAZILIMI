-- S7-A: doviz alacagina Turk Lirasiyla yapilan odemenin kur kaydi. Yeni tablo; mevcut satirlara dokunmaz.
CREATE TABLE "CollectionFxConversion" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "collectionId" TEXT NOT NULL,
    "ledgerEntryId" TEXT NOT NULL,
    "paymentDate" DATE NOT NULL,
    "paymentAmount" DECIMAL(15,2) NOT NULL,
    "paymentCurrency" TEXT NOT NULL,
    "debtCurrency" TEXT NOT NULL,
    "debtAmount" DECIMAL(15,2) NOT NULL,
    "rateType" TEXT NOT NULL,
    "rate" DECIMAL(18,6) NOT NULL,
    "rateDate" DATE NOT NULL,
    "rateSource" TEXT NOT NULL,
    "noRateOnPaymentDay" BOOLEAN NOT NULL DEFAULT false,
    "allocatedAmount" DECIMAL(15,2) NOT NULL,
    "remainderAmount" DECIMAL(15,2) NOT NULL,
    "reversedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CollectionFxConversion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CollectionFxConversion_amounts" CHECK (
      "paymentAmount" > 0 AND "debtAmount" > 0 AND "rate" > 0
      AND "allocatedAmount" >= 0 AND "allocatedAmount" <= "debtAmount"
      AND "remainderAmount" >= 0 AND "remainderAmount" <= "paymentAmount"
    ),
    CONSTRAINT "CollectionFxConversion_currencies" CHECK ("paymentCurrency" <> "debtCurrency"),
    CONSTRAINT "CollectionFxConversion_rate_type" CHECK ("rateType" IN ('EFEKTIF_SATIS', 'DOVIZ_SATIS')),
    CONSTRAINT "CollectionFxConversion_source_written" CHECK (char_length(btrim("rateSource")) >= 3),
    -- Odeme gununde bilinmeyen kur kullanilmaz; onceki gunun kuru ancak acik onayla yazilir
    CONSTRAINT "CollectionFxConversion_rate_day" CHECK (
      "rateDate" <= "paymentDate" AND "noRateOnPaymentDay" = ("rateDate" < "paymentDate")
    )
);

CREATE UNIQUE INDEX "CollectionFxConversion_collectionId_key" ON "CollectionFxConversion"("collectionId");
CREATE UNIQUE INDEX "CollectionFxConversion_ledgerEntryId_key" ON "CollectionFxConversion"("ledgerEntryId");
CREATE INDEX "CollectionFxConversion_tenantId_caseId_idx" ON "CollectionFxConversion"("tenantId", "caseId");
ALTER TABLE "CollectionFxConversion" ADD CONSTRAINT "CollectionFxConversion_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CollectionFxConversion" ADD CONSTRAINT "CollectionFxConversion_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CollectionFxConversion" ADD CONSTRAINT "CollectionFxConversion_ledgerEntryId_fkey" FOREIGN KEY ("ledgerEntryId") REFERENCES "LedgerEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Kur bekleyen odemede hesabina odeme yapilan borclu ancak alacak kalemleri gerektiriyorsa sorulur. Kural yalniz bu bekletme icin
-- genisler: eski kosulu saglayan her satir yeni kosulu da saglar, oteki bekletmelerde borclu yine zorunludur.
ALTER TABLE "CollectionAllocationHold"
  DROP CONSTRAINT "collection_allocation_hold_released_check",
  ADD CONSTRAINT "collection_allocation_hold_released_check" CHECK (
    "status" <> 'RELEASED' OR ("releasedLedgerEntryId" IS NOT NULL AND "releasedAt" IS NOT NULL
      AND ("releasedOnBehalfCaseDebtorId" IS NOT NULL OR COALESCE("metadata"->'details'->>'reasonCode', '') = 'PAYMENT_RATE_PENDING'))
  );
