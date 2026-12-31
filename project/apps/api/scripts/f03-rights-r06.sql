-- F03 KISITLI PROFİL — R06 sürümünün yeni tabloları için ek haklar (K-YETKI)
--
-- Tek liste: src/common/f03-release-rights.ts. Aşağıdaki GRANT satırları o listeyle birebir aynıdır (f03-release-rights.spec.ts ölçer).
-- Migration zincirinde DEĞİLDİR ve hiçbir betik onu kendiliğinden çalıştırmaz; kurulum insan operatörün kararıdır.
-- Yalnız sütun düzeyinde SELECT / INSERT ve izin satırının iki sütununda UPDATE verir; DELETE vermez, var olan hakkı geri almaz.
--
-- Kurulum (sürümün migration'larından SONRA, veritabanı yöneticisiyle, API'nin veritabanına bağlanarak):
--   psql -v ON_ERROR_STOP=1 -c "SET f03.app_role = '<uygulamanın veritabanı rolü>'" -f scripts/f03-rights-r06.sql
-- Dosya tek deyimdir: bir denetim tutmazsa hiçbir hak verilmez. Yeniden çalıştırılabilir; aynı hakları verir.
DO $rights$
DECLARE
  app_role      text := nullif(current_setting('f03.app_role', true), '');
  release_grants text[] := ARRAY[
    'SELECT ("calculationDate", "caseId", "createdAt", "createdById", "engineVersion", "id", "input", "purpose", "rateRows", "rateTableVersion", "referenceId", "result", "ruleVersion", "status", "tenantId"), INSERT ("calculationDate", "caseId", "createdAt", "createdById", "engineVersion", "id", "input", "purpose", "rateRows", "rateTableVersion", "referenceId", "result", "ruleVersion", "status", "tenantId") ON public."InterestCalculationRecord"',
    'INSERT ("createdAt", "effect", "grantedByUserId", "id", "permissionKey", "reason", "scope", "subjectUserId", "tenantId", "updatedAt", "validFrom", "validUntil"), UPDATE ("updatedAt", "validUntil") ON public."PermissionGrant"',
    'SELECT ("action", "actorUserId", "createdAt", "id", "permissionKey", "reason", "reopenedApprovals", "subjectUserId", "tenantId"), INSERT ("action", "actorUserId", "createdAt", "id", "permissionKey", "reason", "reopenedApprovals", "subjectUserId", "tenantId") ON public."FinanceAuthorityChange"',
    'SELECT ("approvedAt", "approvedById", "calculationMethod", "changeReason", "gazetteDate", "gazetteNumber", "previousRateId", "sourceDocumentId", "sourceUrl", "status", "verificationMethod", "verifiedAt") ON public."rate_schedule"',
    'SELECT ("amount", "createdAt", "decidedAt", "decidedById", "decisionReason", "id", "kind", "previousVersionId", "sourceDocumentId", "sourceRef", "sourceUrl", "status", "tenantId", "validFrom", "validTo") ON public."rate_proposal"',
    'SELECT ("action", "annualRate", "createdAt", "id", "interestType", "reason", "tenantId", "validFrom", "validTo") ON public."rate_schedule_history"',
    'SELECT ("createdAt", "decidedById", "decision", "digest", "fullText", "id", "note", "tenantId", "textKey", "version") ON public."DocumentTextApproval"'
  ];
  closed_tables text[] := ARRAY['AdvanceOffsetSplit', 'UnownedExpense', 'UnownedExpenseTransfer', 'OfficeLoss', 'CaseSecurityDeposit', 'CollectionFxConversion', 'rate_source_document', 'TaskServiceDateWarning', 'OwnerConfirmation'];
  item          text;
BEGIN
  IF app_role IS NULL THEN
    RAISE EXCEPTION 'F03_RIGHTS verilmedi: uygulamanın veritabanı rolü yazılmadı. Önce SET f03.app_role = ''<rol>'' çalıştırın.';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'F03_RIGHTS verilmedi: % adında bir rol yok. Önce kısıtlı uygulama rolünü açın.', app_role;
  ELSIF has_table_privilege(app_role, 'public."ClientContact"', 'DELETE') THEN
    RAISE EXCEPTION 'F03_RIGHTS verilmedi: % rolü iletişim satırlarını doğrudan silebiliyor; bu, kısıtlı uygulama rolü değildir.', app_role;
  END IF;

  FOREACH item IN ARRAY release_grants LOOP
    EXECUTE format('GRANT %s TO %I', item, app_role);
  END LOOP;

  -- Sonuç denetimi: tablo adı istenen haklardan okunur. Fazla hak varsa deyim bütünüyle geri alınır.
  FOREACH item IN ARRAY release_grants LOOP
    item := substring(item FROM ' ON (public\."[^"]+")$');
    IF has_table_privilege(app_role, item, 'DELETE') OR has_table_privilege(app_role, item, 'TRUNCATE') THEN
      RAISE EXCEPTION 'F03_RIGHTS verilmedi: % rolünün % üzerinde silme hakkı var; bu, kısıtlı uygulama rolü değildir.', app_role, item;
    END IF;
  END LOOP;
  FOREACH item IN ARRAY closed_tables LOOP
    item := format('public.%I', item);
    IF has_any_column_privilege(app_role, item, 'SELECT, INSERT, UPDATE') OR has_table_privilege(app_role, item, 'DELETE, TRUNCATE') THEN
      RAISE EXCEPTION 'F03_RIGHTS verilmedi: % rolünün, bu profilde kapalı olan % üzerinde hakkı var. Fazla hak kaldırılmadan devam edilmez.', app_role, item;
    END IF;
  END LOOP;
  RAISE NOTICE 'F03_RIGHTS R06 verildi. Uygulama rolü: %.', app_role;
END
$rights$;
