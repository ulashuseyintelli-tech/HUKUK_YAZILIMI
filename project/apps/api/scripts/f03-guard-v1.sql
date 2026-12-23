-- F03 KISITLI PROFİL — f03_guard.clear_channels kurulum tanımı, SÜRÜM 1 (K-EK-13)
--
-- Ne kurar: kısıtlı profilde (HUKUK_F03_LIMITED_WRITES=1) müvekkilin telefon / e-posta satırlarını silebilen TEK yol.
-- Uygulamanın veritabanı rolünün silme hakkı yoktur. İşlev, sahibinin dar hakkıyla ve kendi kapsam denetimiyle siler:
-- çağıran rol, etkin kullanıcı, aynı büro, dosya bağı ve aynı işlemde güncellenmiş müvekkil sürümü aranır.
--
-- Migration zincirinde DEĞİLDİR ve hiçbir betik onu kendiliğinden çalıştırmaz; kurulum insan operatörün kararıdır.
-- Kısıtlı profille açılan API işlevi arar; yoksa ya da rolü çalıştıramıyorsa açılmaz ve nedenini yazar.
--
-- Kurulum (veritabanı yöneticisiyle, API'nin veritabanına bağlanarak; uygulama rolü önceden açılmış olmalı):
--   psql -v ON_ERROR_STOP=1 -c "SET f03.app_role = '<uygulamanın veritabanı rolü>'" -f scripts/f03-guard-v1.sql
-- İşlevin sahibi olarak giriş yapamayan yeni bir rol açılır; adı f03_guard_owner'dır. Başka ad için: SET f03.owner_role.
-- Dosya tek deyimdir: bir denetim tutmazsa hiçbir şey kurulmaz. Şema zaten varsa dokunmadan durur.
--
-- Bu dosya DEĞİŞTİRİLMEZ. Yeni davranış yeni sürüm dosyasıdır (f03-guard-v2.sql). İşlev metni F03 paketindekiyle aynıdır:
-- rol adı 'APP' yazıldığında pg_get_functiondef sha256 = 3f6e423882dce5876c2cd64e28f7eeaa1ed4aba12c6a764777098610e0be789b
DO $install$
DECLARE
  app_role   text := nullif(current_setting('f03.app_role', true), '');
  owner_role text := coalesce(nullif(current_setting('f03.owner_role', true), ''), 'f03_guard_owner');
BEGIN
  IF app_role IS NULL THEN
    RAISE EXCEPTION 'F03_GUARD kurulmadı: uygulamanın veritabanı rolü yazılmadı. Önce SET f03.app_role = ''<rol>'' çalıştırın.';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'F03_GUARD kurulmadı: % adında bir rol yok. Önce kısıtlı uygulama rolünü açın.', app_role;
  ELSIF has_table_privilege(app_role, 'public."ClientContact"', 'DELETE') THEN
    RAISE EXCEPTION 'F03_GUARD kurulmadı: % rolü iletişim satırlarını doğrudan silebiliyor; bu, kısıtlı uygulama rolü değildir.', app_role;
  ELSIF to_regnamespace('f03_guard') IS NOT NULL THEN
    RAISE EXCEPTION 'F03_GUARD kurulmadı: f03_guard şeması zaten var; kurulu tanıma dokunulmadı.';
  END IF;

  EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS', owner_role);
  CREATE SCHEMA f03_guard;
  REVOKE ALL ON SCHEMA f03_guard FROM PUBLIC;
  EXECUTE format('GRANT USAGE ON SCHEMA f03_guard TO %I, %I', app_role, owner_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("clientId","type"), DELETE ON public."ClientContact" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("id","tenantId","version",xmin) ON public."Client" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("id","tenantId","isActive","role") ON public."User" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("id","tenantId") ON public."Case" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("caseId","clientId") ON public."CaseClient" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("caseId","lawyerId") ON public."CaseLawyer" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("caseId","staffMemberId","canView") ON public."CaseStaff" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("id","tenantId","userId","isActive") ON public."Lawyer" TO %I', owner_role);
  EXECUTE format('GRANT SELECT ("id","tenantId","userId","isActive") ON public."StaffMember" TO %I', owner_role);

  EXECUTE replace(format($define$CREATE FUNCTION f03_guard.clear_channels(office_key text, client_key text, actor_key text,
  current_version integer, phone_group boolean, mail_group boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $func$
DECLARE n integer;
BEGIN
 IF session_user <> %L OR phone_group IS NULL OR mail_group IS NULL
   OR NOT (phone_group OR mail_group) OR current_version IS NULL OR current_version < 1
   OR NOT EXISTS (
     SELECT 1 FROM public."Client" c
     JOIN public."CaseClient" cc ON cc."clientId"=c.id
     JOIN public."Case" k ON k.id=cc."caseId" AND k."tenantId"=c."tenantId"
     JOIN public."User" u ON u.id=actor_key AND u."tenantId"=c."tenantId" AND u."isActive" AND u.role IN ('ADMIN','USER')
     WHERE c.id=client_key AND c."tenantId"=office_key AND c.version=current_version
       AND c.xmin=pg_current_xact_id()::xid
       AND (EXISTS (
           SELECT 1 FROM public."CaseLawyer" cl JOIN public."Lawyer" l ON l.id=cl."lawyerId"
           WHERE cl."caseId"=k.id AND l."userId"=u.id AND l."tenantId"=office_key AND l."isActive")
        OR EXISTS (
           SELECT 1 FROM public."CaseStaff" cs JOIN public."StaffMember" s ON s.id=cs."staffMemberId"
           WHERE cs."caseId"=k.id AND cs."canView" AND s."userId"=u.id AND s."tenantId"=office_key AND s."isActive"))
   ) THEN RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='F03_CONTACT_SCOPE'; END IF;
 DELETE FROM public."ClientContact" WHERE "clientId"=client_key AND
   ((mail_group AND "type"='EMAIL') OR (phone_group AND "type" IN ('HOME_PHONE','WORK_PHONE','MOBILE','FAX')));
 GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END
$func$$define$, app_role), E'\r', '');
  EXECUTE format('GRANT CREATE ON SCHEMA f03_guard TO %I', owner_role);
  EXECUTE format('ALTER FUNCTION f03_guard.clear_channels(text,text,text,integer,boolean,boolean) OWNER TO %I', owner_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA f03_guard FROM %I', owner_role);
  REVOKE ALL ON FUNCTION f03_guard.clear_channels(text,text,text,integer,boolean,boolean) FROM PUBLIC;
  EXECUTE format('GRANT EXECUTE ON FUNCTION f03_guard.clear_channels(text,text,text,integer,boolean,boolean) TO %I', app_role);
  COMMENT ON FUNCTION f03_guard.clear_channels(text,text,text,integer,boolean,boolean) IS 'F03 kısıtlı profil, kurulum tanımı sürüm 1';
  RAISE NOTICE 'F03_GUARD sürüm 1 kuruldu. Uygulama rolü: %, işlev sahibi: %.', app_role, owner_role;
END
$install$;
