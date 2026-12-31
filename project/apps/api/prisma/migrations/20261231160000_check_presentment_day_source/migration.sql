-- S41: cekin ibraz gununun dayanagi. Yalniz ekleme; bos olabilir, varsayilan yok, mevcut satir degistirilmez.
-- Dayanagi bos olan eski gun ibraz gunu sayilmaz: faiz durur, avukat ayni gune dayanak yazinca hesap surer.
ALTER TABLE "CaseInstrument" ADD COLUMN "presentmentDateSource" TEXT;
