-- S52-A: Turk Lirasina cevrilmis doviz alacagina odeme. Yalniz yeni, bos birakilabilir sutunlar; mevcut satirlara dokunmaz.
-- Kalem kendi para biriminde (amount), borc TL'de (debtAmount) duser; ikisi ayri saklanir.
ALTER TABLE "LedgerAllocation" ADD COLUMN "debtAmount" DECIMAL(15,2);

-- Odeme gunu kurunun hangi dayanakla uygulandigi: sozlesme, odeme kabulu ya da hukuki dayanak
ALTER TABLE "CollectionFxConversion" ADD COLUMN "rateBasis" TEXT;
-- Borc para birimi TL olan kur kaydi bu surumle baslar; eski kayitlarin borcu dovizdir ve kurali saglar.
ALTER TABLE "CollectionFxConversion" ADD CONSTRAINT "CollectionFxConversion_basis_written" CHECK (
  "debtCurrency" <> 'TRY' OR char_length(btrim(COALESCE("rateBasis", ''))) >= 3
);
