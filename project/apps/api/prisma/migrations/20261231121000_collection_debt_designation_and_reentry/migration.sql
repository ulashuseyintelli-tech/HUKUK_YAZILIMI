-- S22-A (TBK 101) ve S32-A: yalniz yeni, bos birakilabilir sutunlar. Mevcut satirlara dokunmaz.
ALTER TABLE "Collection"
  ADD COLUMN "designatedClaimItemId" TEXT,
  ADD COLUMN "designationBasis" TEXT,
  ADD COLUMN "designationNoticeDate" DATE,
  ADD COLUMN "replacesCollectionId" TEXT,
  ADD COLUMN "reentryReason" TEXT;

-- Borclunun bildirimi gununu, makbuz numarasini tasir; dayanaksiz borc secimi yazilamaz
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_debt_designation_complete" CHECK (
  ("designatedClaimItemId" IS NULL AND "designationBasis" IS NULL AND "designationNoticeDate" IS NULL)
  OR ("designatedClaimItemId" IS NOT NULL AND "designationBasis" IS NOT NULL AND (
    ("designationBasis" = 'DEBTOR_NOTICE' AND "designationNoticeDate" IS NOT NULL)
    OR ("designationBasis" = 'RECEIPT' AND "designationNoticeDate" IS NULL AND "receiptNo" IS NOT NULL)
  ))
);
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_reentry_complete" CHECK (
  ("replacesCollectionId" IS NULL AND "reentryReason" IS NULL)
  OR ("replacesCollectionId" IS NOT NULL AND "replacesCollectionId" <> "id" AND btrim(COALESCE("reentryReason", '')) <> '')
);

-- Iptal edilmis bir tahsilat yalniz bir kez yeniden kaydedilir
CREATE UNIQUE INDEX "Collection_tenantId_replacesCollectionId_key" ON "Collection"("tenantId", "replacesCollectionId");
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_tenantId_replacesCollectionId_fkey"
  FOREIGN KEY ("tenantId", "replacesCollectionId") REFERENCES "Collection"("tenantId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_designatedClaimItemId_fkey"
  FOREIGN KEY ("designatedClaimItemId") REFERENCES "ClaimItem"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
