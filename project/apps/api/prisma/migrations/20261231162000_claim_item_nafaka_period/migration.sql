-- S27: nafakanın her ayı ayrı alacak kalemidir. Eski satırlar NULL kalır; geri doldurma yoktur.
ALTER TABLE "ClaimItem" ADD COLUMN "nafakaPeriodKey" TEXT;
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_nafakaPeriodKey_check"
  CHECK ("nafakaPeriodKey" IS NULL OR ("itemType" = 'PRINCIPAL' AND "nafakaPeriodKey" ~ '^(YOKSULLUK|ISTIRAK|TEDBIR|DIGER):[^:]{0,40}:[0-9]{4}-(0[1-9]|1[0-2])$'));
-- Aynı nafakanın aynı ayı bir dosyada iki kez istenemez; iptal edilen kalem ayı serbest bırakır.
CREATE UNIQUE INDEX "ClaimItem_nafakaPeriodKey_active_key" ON "ClaimItem" ("caseId", "nafakaPeriodKey")
  WHERE "nafakaPeriodKey" IS NOT NULL AND "status" <> 'CANCELLED';
