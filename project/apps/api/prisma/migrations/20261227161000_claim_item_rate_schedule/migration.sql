-- FINAL R06 faiz: alacağa bağlı, kaynağı yazılı oran çizelgesi ve ödeme çevrim kayıtları. Yalnız ekler; hiçbir mevcut satır değişmez.
-- Boş kayıt SQL NULL ya da JSON null olabilir (satır kopyalama JSON null yazar); boş dizi ve dizi dışı değer reddedilir.
-- Yazım yalnız mevcut "yüksek etkili kalem değişikliği" onayından geçer (iki kişi); önceki değer onay kaydındadır.
ALTER TABLE "ClaimItem" ADD COLUMN "interestRateSchedule" JSONB;
ALTER TABLE "ClaimItem" ADD COLUMN "paymentConversions" JSONB;
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_interestRateSchedule_check"
  CHECK ("interestRateSchedule" IS NULL OR jsonb_typeof("interestRateSchedule") = 'null' OR (jsonb_typeof("interestRateSchedule") = 'array' AND jsonb_array_length("interestRateSchedule") > 0));
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_paymentConversions_check"
  CHECK ("paymentConversions" IS NULL OR jsonb_typeof("paymentConversions") = 'null' OR (jsonb_typeof("paymentConversions") = 'array' AND jsonb_array_length("paymentConversions") > 0));
