-- CANLIDA ÇALIŞTIRILMADI (yalnız tek kullanımlık veritabanında denendi). YENİ sürüme dönülürken, API KAPALIYKEN, `prisma migrate deploy`dan ÖNCE
-- çalıştırılır. Eski sürüm açıkken ASLA çalıştırılmaz: mali bilgi herkese açılır. Veri değişmez.
-- Kısıtlı kurulumda ardından scripts/f03-rights-r06.sql yeniden çalıştırılır (izin yazma hakkı geri gelir).
-- psql -X -v ON_ERROR_STOP=1 -d <veritabanı> -f <bu dosya> ; veritabanı SAHİBİ hesabıyla. Çıkış kodu 0 değilse hiçbir şey yazılmamıştır; durun.
DO $ac$
DECLARE t text; n int := 0;
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'hy_mali_kilit') THEN RAISE EXCEPTION 'Mali kilit kurulu değil.'; END IF;
  DROP VIEW public."AuditLog";
  FOR t IN SELECT relname FROM pg_class WHERE relnamespace = 'hy_mali_kilit'::regnamespace AND relkind = 'r' ORDER BY 1 LOOP
    EXECUTE format('ALTER TABLE hy_mali_kilit.%I SET SCHEMA public', t); n := n + 1;
  END LOOP;
  IF n <> 58 THEN RAISE EXCEPTION 'Beklenen 58 tablo yerine % tablo bulundu.', n; END IF;
  DROP TRIGGER hy_mali_kilit_izin ON public."PermissionGrant";
  DROP FUNCTION hy_mali_kilit.denetim_yaz();
  DROP FUNCTION hy_mali_kilit.okuma_reddi();
  DROP FUNCTION hy_mali_kilit.izin_yazma_reddi();
  DROP SCHEMA hy_mali_kilit;
END
$ac$;
