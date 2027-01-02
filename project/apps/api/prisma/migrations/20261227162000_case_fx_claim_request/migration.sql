-- K-20: dovizli alacakta talep bicimi, kur turu, kur, kurun kaynagi ve Turk Lirasi karsiligi.
-- Yalniz ekleme; hepsi bos olabilir, varsayilan deger yok. Mevcut dosyalar bos kalir ve ekranda "belirlenmedi" gorunur.
-- Gecerli degerleri uygulama denetler (apps/api/src/modules/case/fx-claim/fx-claim.ts); kur gunu mevcut "exchangeDate"dir.
ALTER TABLE "Case" ADD COLUMN "fxClaimForm" TEXT;
ALTER TABLE "Case" ADD COLUMN "fxRateType" TEXT;
ALTER TABLE "Case" ADD COLUMN "fxRate" DECIMAL(18,6);
ALTER TABLE "Case" ADD COLUMN "fxRateSource" TEXT;
ALTER TABLE "Case" ADD COLUMN "fxTlEquivalent" DECIMAL(18,2);
