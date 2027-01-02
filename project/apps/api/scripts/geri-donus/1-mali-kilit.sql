-- CANLIDA ÇALIŞTIRILMADI (yalnız tek kullanımlık veritabanında denendi). ESKİ SÜRÜM AÇILMADAN ÖNCE, API KAPALIYKEN çalıştırılır.
-- Neden (owner kararı S17-A): eski derleme müvekkil bazında mali izin kuralını, belge metni onayını ve oran onayını bilmez. Açılırsa mali bilgi
-- herkese açılır; onaysız ödeme emri, takip talebi ve UYAP dosyası üretilir.
-- Ne yapar: mali tabloları ve belge / faiz üretiminin okuduğu alacak, evrak ve oran tablolarını public şemasından hy_mali_kilit şemasına taşır.
-- Eski derleme bu tabloları bulamaz; ilgili uçlar hata verir ve KAPALI kalır (0,00 ya da boş liste göstermez). Mali izin satırı yazmak da
-- reddedilir; yalnız bitiş anını öne almak serbesttir. Kısıtlı kurulumda rolün izin yazma hakkı da kaldırılır (yeni sürüme dönünce
-- f03-rights-r06.sql geri verir). VERİ SİLMEZ, DEĞİŞTİRMEZ. Açma: 3-mali-kilit-ac.sql.
-- YETMEZ: verisini istekten alan belge ve faiz uçları (örneğin POST /template-engine/odeme-emri) veritabanına hiç sormaz. Eski derleme bu yüzden
-- YALNIZ 4-eski-surum-kapisi.cjs ile açılır.
-- Tam kurulum   : psql -X -v ON_ERROR_STOP=1 -d <veritabanı> -f <bu dosya>
-- Kısıtlı kurulum: psql -X -v ON_ERROR_STOP=1 -d <veritabanı> -c "SET f03.app_role = '<API rolü>'" -f <bu dosya>
-- Veritabanı SAHİBİ hesabıyla. Çıkış kodu 0 değilse hiçbir şey yazılmamıştır; durun.
DO $kilit$
DECLARE
  t text;
  c record;
  app_role text := coalesce(current_setting('f03.app_role', true), '');
  kapali text[] := ARRAY[
    'Collection','CollectionAllocation','CollectionAllocationHold','CollectionDisposition','CollectionDispositionLine','CollectionDispositionExpenseApplication','CollectionOverpayment',
    'ClientPayout','ClientPayoutAllocation','ClientPayoutManualReversal','ClientOffset','AdvanceOffsetSplit','UnownedExpense',
    'ClientStatement','ClientStatementLine','ClientStatementDeliveryLedger','ClientStatementNativeSet','ClientStatementNativeDocument','ClientStatementNativeArtifact','ClientStatementNativeDelivery',
    'ClientFinancialDisclosure','ClientFinancialDisclosureVersion','ClientFinancialDisclosureLine',
    'ExpenseRequest','ExpenseRequestItem','ExpensePayment','ExpensePaymentReversal','ExpenseAuditLog','ExpenseBlockReason',
    'LedgerEntry','LedgerAllocation','BalanceLedger','BalanceLedgerOwner','CaseBalance','AccountingJournalEntry','AccountingJournalLine',
    'BankTransaction','BankSettlementEvidence','LegalApplication','LegalApplicationBatch','ApplicationAttribution','CaseFeeAgreement','RiskReport','OfficeApprovalRequest',
    'ClientApprovalRequest','ClientApprovalEvent','ClientNotification','AuditLog',
    -- Belge, UYAP dosyası ve faiz üretiminin okudukları
    'ClaimItem','Due','CaseInstrument','CaseJudgment','CaseLease','rate_schedule','InterestRate','interest_calculation_log','interest_segment_log','DocumentArtifact'];
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'hy_mali_kilit') THEN RAISE EXCEPTION 'Mali kilit zaten kurulu; ikinci kez kurulmaz.'; END IF;
  -- Kısıtlı kurulum f03_guard şemasından tanınır; API'nin rolü, o şemadaki işlevi çalıştırabilen roldür. Yanlış ya da eksik rol durdurur.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'f03_guard') THEN
    IF app_role = '' THEN RAISE EXCEPTION 'Bu veritabanında kısıtlı kurulum var (f03_guard): f03.app_role yazılmadı. Eski sürümü AÇMAYIN.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role AND rolcanlogin AND NOT rolsuper) THEN
      RAISE EXCEPTION 'Kısıtlı rol bulunamadı ya da süper kullanıcı. Eski sürümü AÇMAYIN.';
    END IF;
    IF NOT coalesce((SELECT bool_or(has_function_privilege(app_role, p.oid, 'EXECUTE')) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'f03_guard' AND p.proname = 'clear_channels'), false) THEN
      RAISE EXCEPTION '% rolü kısıtlı kurulumun API rolü değil (f03_guard işlevini çalıştıramıyor). Eski sürümü AÇMAYIN.', app_role;
    END IF;
    EXECUTE format('REVOKE INSERT, UPDATE ON public."PermissionGrant" FROM %I', app_role);
    -- Yetkisiz hesapla REVOKE hata vermez: hakkın gerçekten kalktığı denetlenir.
    IF has_any_column_privilege(app_role, 'public."PermissionGrant"', 'INSERT') OR has_any_column_privilege(app_role, 'public."PermissionGrant"', 'UPDATE') THEN
      RAISE EXCEPTION 'Hak KALKMADI: % rolü izin kaydına hâlâ yazabiliyor. Veritabanı sahibi hesabıyla yeniden çalıştırın.', app_role;
    END IF;
  ELSIF app_role <> '' THEN
    RAISE EXCEPTION 'f03.app_role yazıldı ama bu veritabanında kısıtlı kurulum (f03_guard) yok. Doğru veritabanında olduğunuzu denetleyin.';
  END IF;

  CREATE SCHEMA hy_mali_kilit;
  REVOKE ALL ON SCHEMA hy_mali_kilit FROM PUBLIC;
  FOREACH t IN ARRAY kapali LOOP
    -- Tablo yoksa durur: eksik kilit, kilit yokmuş gibi sayılır.
    EXECUTE format('ALTER TABLE public.%I SET SCHEMA hy_mali_kilit', t);
  END LOOP;

  -- Denetim kaydı yazılmayı sürdürür, okunması kapanır: metinlerinde tutar bulunur.
  CREATE FUNCTION hy_mali_kilit.okuma_reddi() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $f$
  BEGIN RAISE EXCEPTION 'Mali kilit: denetim kaydı eski sürümde okunamaz.' USING ERRCODE = '42501'; END
  $f$;
  CREATE VIEW public."AuditLog" AS SELECT * FROM hy_mali_kilit."AuditLog" WHERE hy_mali_kilit.okuma_reddi();
  CREATE FUNCTION hy_mali_kilit.denetim_yaz() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $f$
  BEGIN INSERT INTO hy_mali_kilit."AuditLog" SELECT NEW.*; RETURN NEW; END
  $f$;
  CREATE TRIGGER hy_mali_kilit_denetim INSTEAD OF INSERT ON public."AuditLog" FOR EACH ROW EXECUTE FUNCTION hy_mali_kilit.denetim_yaz();
  FOR c IN SELECT a.attname, pg_get_expr(d.adbin, d.adrelid) AS ifade FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'hy_mali_kilit."AuditLog"'::regclass AND NOT a.attisdropped LOOP
    EXECUTE format('ALTER VIEW public."AuditLog" ALTER COLUMN %I SET DEFAULT %s', c.attname, c.ifade);
  END LOOP;
  -- Denetim tablosuna yazabilen roller görünüme de yazabilir (kısıtlı kurulumda hak sütun bazındadır).
  FOR c IN SELECT r.rolname FROM pg_roles r WHERE NOT r.rolsuper AND r.rolname !~ '^pg_' AND has_any_column_privilege(r.rolname, 'hy_mali_kilit."AuditLog"', 'INSERT') LOOP
    EXECUTE format('GRANT SELECT, INSERT ON public."AuditLog" TO %I', c.rolname);
  END LOOP;

  CREATE FUNCTION hy_mali_kilit.izin_yazma_reddi() RETURNS trigger LANGUAGE plpgsql AS $f$
  BEGIN
    IF NOT (starts_with(NEW."permissionKey", 'office.client_finance.') OR NEW."permissionKey" = 'office.finance.second_approver') THEN
      IF TG_OP = 'INSERT' OR NOT (starts_with(OLD."permissionKey", 'office.client_finance.') OR OLD."permissionKey" = 'office.finance.second_approver') THEN RETURN NEW; END IF;
    ELSIF TG_OP = 'UPDATE' AND NEW."validUntil" IS NOT NULL AND (OLD."validUntil" IS NULL OR NEW."validUntil" <= OLD."validUntil")
      AND (to_jsonb(NEW) - 'validUntil' - 'updatedAt') = (to_jsonb(OLD) - 'validUntil' - 'updatedAt') THEN RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Mali kilit açık değil: eski sürümde mali izin yazılamaz.' USING ERRCODE = '42501';
  END
  $f$;
  CREATE TRIGGER hy_mali_kilit_izin BEFORE INSERT OR UPDATE ON public."PermissionGrant" FOR EACH ROW EXECUTE FUNCTION hy_mali_kilit.izin_yazma_reddi();
  ALTER TABLE public."PermissionGrant" ENABLE ALWAYS TRIGGER hy_mali_kilit_izin;
END
$kilit$;
