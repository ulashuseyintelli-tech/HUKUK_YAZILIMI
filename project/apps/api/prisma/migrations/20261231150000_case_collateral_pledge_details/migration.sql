-- S45: ipotek akit tablosunun niteligi (IIK m. 149, 149/b, 150/i), rehin maliki ve sonra gelen rehin hakki sahibi (m. 145).
-- Yalniz ekleme; hepsi bos olabilir, varsayilan deger yok. Mevcut kayitlar bos kalir ve belge bu bilgiler yazilana kadar cikmaz.
-- Gecerli degerleri uygulama denetler (apps/api/src/modules/case-collateral/pledge-record.ts).
ALTER TABLE "CaseCollateral" ADD COLUMN "mortgageDeedNature" TEXT;
ALTER TABLE "CaseCollateral" ADD COLUMN "accountStatementServedAt" DATE;
ALTER TABLE "CaseCollateral" ADD COLUMN "ownerStatus" TEXT;
ALTER TABLE "CaseCollateral" ADD COLUMN "ownerName" TEXT;
ALTER TABLE "CaseCollateral" ADD COLUMN "ownerAddress" TEXT;
ALTER TABLE "CaseCollateral" ADD COLUMN "subsequentCreditor" TEXT;
ALTER TABLE "CaseCollateral" ADD COLUMN "subsequentAddress" TEXT;
