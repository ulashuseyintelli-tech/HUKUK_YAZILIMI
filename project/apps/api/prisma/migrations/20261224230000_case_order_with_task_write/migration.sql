-- Kısıtlı profil (F03): dosyaya bağlı görev yazımı ile dosya güncellemesinin sırası.
--
-- Kısıtlı rolün "Case" üzerinde güncelleme hakkı yoktur, bu yüzden dosya satırını kilitleyemez. Yerine aynı dosyanın
-- danışma kilidini alır; burada kurulan tetikleyici dosyayı güncelleyen HER işlemi (uygulama, betik, doğrudan SQL) aynı
-- kilitte sıraya koyar. Anahtar src/common/case-task-order.ts ile aynıdır; ikisi birlikte değişir.
--
-- Dosya güncelleyenler PAYLAŞIMLI alır: birbirlerini beklemezler. Anahtar 1024 değere indirilir: çok satırlı güncelleme
-- kilit tablosunu dolduramaz. Yeni hak verilmez; işlevi hiçbir rol doğrudan çağıramaz. Tabloya ve veriye dokunulmaz.
CREATE FUNCTION "orderCaseWithTaskWrite"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock_shared(20261224, hashtext(OLD."id") & 1023);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION "orderCaseWithTaskWrite"() FROM PUBLIC;

CREATE TRIGGER "Case_order_with_task_write" BEFORE UPDATE ON "Case"
    FOR EACH ROW EXECUTE FUNCTION "orderCaseWithTaskWrite"();
