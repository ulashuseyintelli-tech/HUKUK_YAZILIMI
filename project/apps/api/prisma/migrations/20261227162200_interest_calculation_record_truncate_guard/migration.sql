-- K-14 / E-11: satir tetikleyicisi TRUNCATE sirasinda calismaz; hesap kayitlari toplu olarak da silinemez.
-- Yalniz yeni islev ve tetikleyici; mevcut satirlara dokunmaz. Dosya silinince kaydin birlikte gitmesi degismez.
CREATE FUNCTION "guard_interest_calculation_record_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'InterestCalculationRecord history cannot be truncated';
END;
$$;
CREATE TRIGGER "InterestCalculationRecord_no_truncate" BEFORE TRUNCATE ON "InterestCalculationRecord" FOR EACH STATEMENT EXECUTE FUNCTION "guard_interest_calculation_record_truncate"();
