-- G-4: satir tetikleyicisi TRUNCATE sirasinda calismaz; oran gecmisi toplu olarak da silinemez.
-- Yalniz yeni islev ve tetikleyici; mevcut satirlara dokunmaz.
CREATE FUNCTION "guard_rate_schedule_history_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rate_schedule_history cannot be truncated';
END;
$$;
CREATE TRIGGER "rate_schedule_history_no_truncate" BEFORE TRUNCATE ON "rate_schedule_history" FOR EACH STATEMENT EXECUTE FUNCTION "guard_rate_schedule_history_truncate"();
