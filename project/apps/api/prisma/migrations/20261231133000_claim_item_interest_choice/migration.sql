-- S23-A: avukatın iki hesap arasındaki gerekçeli seçimi (TTK 1530 / avans; yazılı oran / TBK m.88 ve m.120 sınırı). Yalnız ekler;
-- hiçbir mevcut satır değişmez. Yazım mevcut "yüksek etkili kalem değişikliği" onayından geçer; önceki değer onay kaydındadır.
ALTER TABLE "ClaimItem" ADD COLUMN "interestChoice" JSONB;
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_interestChoice_check"
  CHECK ("interestChoice" IS NULL OR jsonb_typeof("interestChoice") IN ('null', 'object'));
