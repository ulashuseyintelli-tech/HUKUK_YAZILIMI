-- CANLIDA ÇALIŞTIRILMADI. ESKİ SÜRÜM AÇILMADAN HEMEN ÖNCE çalıştırılır; çıkış kodu 0 değilse eski sürüm AÇILMAZ. Yalnız okur, hiçbir şey yazmaz.
-- Mali kilit (1-mali-kilit.sql) eksiksiz kurulu değilse DURUR (owner kararı S17-A).
-- Bu denetim veritabanını ölçer. Eski derlemenin kapıyla açıldığını ölçmez: onu 4-eski-surum-kapisi.cjs --denetle ölçer, ikisi de geçmelidir.
-- Çalıştırma biçimi 1-mali-kilit.sql ile aynıdır; kısıtlı kurulumda f03.app_role yine yazılır.
DO $denetim$
DECLARE
  app_role text := coalesce(current_setting('f03.app_role', true), '');
  active int := (SELECT count(*) FROM public."PermissionGrant" WHERE effect = 'ALLOW' AND scope = 'GLOBAL' AND ("validUntil" IS NULL OR "validUntil" > timezone('utc', now()))
    AND (starts_with("permissionKey", 'office.client_finance.') OR "permissionKey" = 'office.finance.second_approver'));
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'hy_mali_kilit') THEN
    RAISE EXCEPTION 'Mali kilit kurulu değil: eski sürümde mali bilgi, işlem ve onaysız belge herkese açılır. Eski sürümü AÇMAYIN; önce 1-mali-kilit.sql çalıştırın.';
  END IF;
  IF (SELECT count(*) FROM pg_class WHERE relnamespace = 'hy_mali_kilit'::regnamespace AND relkind = 'r') <> 58
    OR EXISTS (SELECT 1 FROM unnest(ARRAY['Collection','ClientPayout','ClaimItem','Due','CaseInstrument','CaseJudgment','rate_schedule','DocumentArtifact']) ad WHERE to_regclass(format('public.%I', ad)) IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public."PermissionGrant"'::regclass AND tgname = 'hy_mali_kilit_izin' AND tgenabled = 'A') THEN
    RAISE EXCEPTION 'Mali kilit eksik. Eski sürümü AÇMAYIN.';
  END IF;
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
    IF has_any_column_privilege(app_role, 'public."PermissionGrant"', 'INSERT') OR has_any_column_privilege(app_role, 'public."PermissionGrant"', 'UPDATE') THEN
      RAISE EXCEPTION '% rolü hâlâ mali izin yazabiliyor. Eski sürümü AÇMAYIN.', app_role;
    END IF;
  ELSIF app_role <> '' THEN
    RAISE EXCEPTION 'f03.app_role yazıldı ama bu veritabanında kısıtlı kurulum (f03_guard) yok. Doğru veritabanında olduğunuzu denetleyin.';
  END IF;
  RAISE NOTICE 'VERİTABANI DENETİMİ GEÇTİ. Etkin mali izin sayısı: %. Not alın. Eski sürümü yalnız 4-eski-surum-kapisi.cjs ile açın.', active;
END
$denetim$;
