-- FINAL R06 faiz: ilam vekâlet ücreti / yargılama giderine yasal faizden başka faiz istenmesinin ilamdaki dayanağı.
-- Yalnız ekler; hiçbir mevcut satır değişmez. Yazım mevcut "yüksek etkili kalem değişikliği" onayından geçer (iki kişi).
ALTER TABLE "ClaimItem" ADD COLUMN "judgmentInterestSource" TEXT;
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_judgmentInterestSource_check"
  CHECK ("judgmentInterestSource" IS NULL OR char_length(btrim("judgmentInterestSource")) BETWEEN 3 AND 300);
