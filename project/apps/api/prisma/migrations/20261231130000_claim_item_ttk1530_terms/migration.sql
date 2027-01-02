-- FINAL R06 faiz: TTK m.1530 geç ödeme faizinin koşul kaydı. Yalnız ekler; hiçbir mevcut satır değişmez.
-- Boş kayıt SQL NULL ya da JSON null olabilir (satır kopyalama JSON null yazar); nesne dışı değer reddedilir.
-- Yazım yalnız mevcut "yüksek etkili kalem değişikliği" onayından geçer (iki kişi); önceki değer onay kaydındadır.
ALTER TABLE "ClaimItem" ADD COLUMN "ttk1530Terms" JSONB;
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_ttk1530Terms_check"
  CHECK ("ttk1530Terms" IS NULL OR jsonb_typeof("ttk1530Terms") IN ('null', 'object'));
