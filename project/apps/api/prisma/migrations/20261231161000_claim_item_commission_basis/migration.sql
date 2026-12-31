-- S25: komisyonun hukuki dayanağı kalemin adından tahmin edilmez, alanda durur. Eski satırlar NULL kalır; geri doldurma yoktur.
ALTER TABLE "ClaimItem" ADD COLUMN "commissionBasis" TEXT;
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_commissionBasis_check"
  CHECK ("commissionBasis" IS NULL OR ("itemType" = 'EXPENSE' AND "commissionBasis" IN ('KAMBIYO_SENEDI', 'DIGER')));
