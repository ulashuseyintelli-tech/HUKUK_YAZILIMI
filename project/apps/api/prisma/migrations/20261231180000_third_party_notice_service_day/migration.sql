-- 89 suresi teblig gununden sayilir (IIK m. 89). Uc bos (nullable) sutun; mevcut satirlara dokunmaz, gun turetilmez.
ALTER TABLE "ThirdParty"
  ADD COLUMN "ihbarname89_1_served_on" DATE,
  ADD COLUMN "ihbarname89_2_served_on" DATE,
  ADD COLUMN "ihbarname89_3_served_on" DATE;
