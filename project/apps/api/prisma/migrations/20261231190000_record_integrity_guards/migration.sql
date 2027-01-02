-- 31.12.2026 kayitlarinin butunlugu: uygulamadaki kurallarin veritabani karsiligi. Yeni sutun, enum degeri ve veri yazimi yok.
-- Degisen kisitlar yalniz ayni surumun actigi tablo ve sutunlardadir ve daralir; onceki surumun satirlari kosullari saglar.

-- 1) TBK 101: makbuza dayanan borc seciminde makbuz numarasi bosluktan ibaret olamaz. Desen, uygulamanin bos saydigi (trim) karakterlerdir.
ALTER TABLE "Collection"
  DROP CONSTRAINT "Collection_debt_designation_complete",
  ADD CONSTRAINT "Collection_debt_designation_complete" CHECK (
    ("designatedClaimItemId" IS NULL AND "designationBasis" IS NULL AND "designationNoticeDate" IS NULL)
    OR ("designatedClaimItemId" IS NOT NULL AND "designationBasis" IS NOT NULL AND (
      ("designationBasis" = 'DEBTOR_NOTICE' AND "designationNoticeDate" IS NOT NULL)
      OR ("designationBasis" = 'RECEIPT' AND "designationNoticeDate" IS NULL AND COALESCE("receiptNo", '') ~ '[^ \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]')
    ))
  );
CREATE INDEX "Collection_designatedClaimItemId_idx" ON "Collection"("designatedClaimItemId");

-- Secilen alacak ve yeniden kaydedilen tahsilat ayni dosyadadir; yalniz iptal edilmis tahsilat yeniden kaydedilir.
CREATE FUNCTION "guard_collection_links"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."designatedClaimItemId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ClaimItem" WHERE "id" = NEW."designatedClaimItemId" AND "tenantId" = NEW."tenantId" AND "caseId" = NEW."caseId") THEN
    RAISE EXCEPTION 'Collection designated claim must belong to the same case' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."replacesCollectionId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Collection" WHERE "id" = NEW."replacesCollectionId" AND "tenantId" = NEW."tenantId" AND "caseId" = NEW."caseId" AND "status" = 'CANCELLED') THEN
    RAISE EXCEPTION 'Collection re-entry must replace a cancelled collection of the same case' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Collection_links_guard" BEFORE INSERT OR UPDATE OF "designatedClaimItemId", "replacesCollectionId", "caseId", "tenantId" ON "Collection"
  FOR EACH ROW WHEN (NEW."designatedClaimItemId" IS NOT NULL OR NEW."replacesCollectionId" IS NOT NULL) EXECUTE FUNCTION "guard_collection_links"();

-- 2) Kur kaydi: borc karsiligi kurdan hesaplanan tutardir (convertPayment ile ayni yuvarlama); satirda yalniz iptal isareti bir kez yazilir.
ALTER TABLE "CollectionFxConversion" ADD CONSTRAINT "CollectionFxConversion_rate_applied" CHECK (
  "paymentAmount" <> 'NaN' AND "rate" <> 'NaN'
  AND "debtAmount" = CASE WHEN "debtCurrency" = 'TRY' THEN round("paymentAmount" * "rate", 2) ELSE round("paymentAmount" / "rate", 2) END
);
CREATE FUNCTION "guard_collection_fx_conversion"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM "Collection" WHERE "id" = NEW."collectionId" AND "tenantId" = NEW."tenantId" AND "caseId" = NEW."caseId")
       OR NOT EXISTS (SELECT 1 FROM "LedgerEntry" WHERE "id" = NEW."ledgerEntryId" AND "tenantId" = NEW."tenantId" AND "caseId" = NEW."caseId") THEN
      RAISE EXCEPTION 'CollectionFxConversion must belong to the same case' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."reversedAt" IS NOT NULL OR (to_jsonb(NEW) - 'reversedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'reversedAt') THEN
      RAISE EXCEPTION 'CollectionFxConversion is immutable';
    END IF;
    RETURN NEW;
  END IF;
  -- Yalniz bagli oldugu dosya, tahsilat ya da defter satiri silinirken birlikte gider
  IF EXISTS (SELECT 1 FROM "Case" WHERE "id" = OLD."caseId") AND EXISTS (SELECT 1 FROM "Collection" WHERE "id" = OLD."collectionId")
     AND EXISTS (SELECT 1 FROM "LedgerEntry" WHERE "id" = OLD."ledgerEntryId") THEN
    RAISE EXCEPTION 'CollectionFxConversion history cannot be deleted';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "CollectionFxConversion_guard" BEFORE INSERT OR UPDATE OR DELETE ON "CollectionFxConversion" FOR EACH ROW EXECUTE FUNCTION "guard_collection_fx_conversion"();

-- 3) Teminat: dosya ve tahsilat ayni buro ve dosyadandir; kapanis gerekcelidir ve yatirma gununden once olamaz.
-- NO ACTION: dosya tek basina silinemez; buro kaydi butunuyle silinirken denetim deyim sonunda yapilir (OfficeLoss ile ayni).
ALTER TABLE "CaseSecurityDeposit"
  DROP CONSTRAINT "CaseSecurityDeposit_caseId_fkey",
  DROP CONSTRAINT "CaseSecurityDeposit_collectionId_fkey",
  ADD CONSTRAINT "CaseSecurityDeposit_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "CaseSecurityDeposit_caseId_tenantId_fkey" FOREIGN KEY ("caseId", "tenantId") REFERENCES "Case"("id", "tenantId") ON DELETE NO ACTION ON UPDATE CASCADE,
  ADD CONSTRAINT "CaseSecurityDeposit_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
  ADD CONSTRAINT "CaseSecurityDeposit_values" CHECK (
    "amount" <> 'NaN' AND ("closeReason" IS NULL OR "closeReason" ~ '[^ \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') AND ("closedAt" IS NULL OR "closedAt" >= "depositedAt")
  );
CREATE FUNCTION "guard_case_security_deposit_collection"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Collection" WHERE "id" = NEW."collectionId" AND "tenantId" = NEW."tenantId" AND "caseId" = NEW."caseId") THEN
    RAISE EXCEPTION 'CaseSecurityDeposit collection must belong to the same case' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CaseSecurityDeposit_collection_guard" BEFORE INSERT OR UPDATE OF "collectionId", "caseId", "tenantId" ON "CaseSecurityDeposit"
  FOR EACH ROW WHEN (NEW."collectionId" IS NOT NULL) EXECUTE FUNCTION "guard_case_security_deposit_collection"();

-- 4) Gider aktarimi, mali yetki gecmisi, takvim / hukukcu teyidi ve gorev uyarisi ayni buronun kayitlarina baglanir.
CREATE FUNCTION "guard_unowned_expense_transfer_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "UnownedExpense" e WHERE e."id" = NEW."unownedExpenseId" AND e."tenantId" = NEW."tenantId"
       AND (NEW."expenseRequestId" IS NULL OR EXISTS (
         SELECT 1 FROM "ExpenseRequest" r WHERE r."id" = NEW."expenseRequestId" AND r."tenantId" = NEW."tenantId" AND r."caseId" = e."caseId"))) THEN
    RAISE EXCEPTION 'UnownedExpenseTransfer must belong to the same tenant and case' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "UnownedExpenseTransfer_scope" BEFORE INSERT ON "UnownedExpenseTransfer" FOR EACH ROW EXECUTE FUNCTION "guard_unowned_expense_transfer_scope"();

-- Iki imzali kayit: hazirlayan ve onaylayan buronun kisisidir; gerekce ve belge gorunur metindir.
CREATE FUNCTION "guard_office_finance_record_signers"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."createdById" AND "tenantId" = NEW."tenantId")
     OR NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."approvedById" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION '% must be signed by users of the tenant', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."reason" !~ '[^ \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' OR NEW."documentRef" !~ '[^ \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]' THEN
    RAISE EXCEPTION '% needs a reason and document', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OfficeLoss_signers" BEFORE INSERT ON "OfficeLoss" FOR EACH ROW EXECUTE FUNCTION "guard_office_finance_record_signers"();
CREATE TRIGGER "UnownedExpenseTransfer_signers" BEFORE INSERT ON "UnownedExpenseTransfer" FOR EACH ROW EXECUTE FUNCTION "guard_office_finance_record_signers"();

CREATE FUNCTION "guard_finance_authority_change_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."subjectUserId" AND "tenantId" = NEW."tenantId")
     OR NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."actorUserId" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'FinanceAuthorityChange must belong to users of the tenant' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "FinanceAuthorityChange_scope" BEFORE INSERT ON "FinanceAuthorityChange" FOR EACH ROW EXECUTE FUNCTION "guard_finance_authority_change_scope"();

CREATE FUNCTION "guard_owner_confirmation_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."decidedById" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'OwnerConfirmation decision must belong to a user of the tenant' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OwnerConfirmation_scope" BEFORE INSERT ON "OwnerConfirmation" FOR EACH ROW EXECUTE FUNCTION "guard_owner_confirmation_scope"();

CREATE FUNCTION "guard_task_service_date_warning_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Task" t JOIN "Tebligat" n ON n."tenantId" = t."tenantId" AND n."caseId" = t."caseId"
       WHERE t."id" = NEW."taskId" AND n."id" = NEW."tebligatId" AND t."tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'TaskServiceDateWarning must belong to the same tenant and the same case' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "TaskServiceDateWarning_scope" BEFORE INSERT OR UPDATE OF "taskId", "tebligatId", "tenantId" ON "TaskServiceDateWarning"
  FOR EACH ROW EXECUTE FUNCTION "guard_task_service_date_warning_scope"();

-- 5) Resmi oran (S3-B, S29). Onayli satir yalniz ONAYLI adaydan yazilir; onay sonradan eklenemez. Satir ya adayin butun degerlerini tasir
-- ya da duzeltmede yerine gecilen onayli satirin yeni donem disinda kalan gunlerini eski degerleriyle surdurur (RateScheduleService.applyApproved).
-- Onaysiz eski satirlar kapsam disidir; hesaba girmezler. Onayli donemler cakismaz. Kilit, es zamanli iki yazimin birbirini gormeden gecmesini engeller.
CREATE FUNCTION "guard_rate_schedule_approval_source"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."approvedById", NEW."approvedAt", NEW."proposalId", NEW."sourceDocumentId")
     IS DISTINCT FROM (OLD."approvedById", OLD."approvedAt", OLD."proposalId", OLD."sourceDocumentId") THEN
    RAISE EXCEPTION 'rate_schedule approval cannot be changed after the row is written' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."proposalId" IS NULL AND NEW."approvedById" IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NOT EXISTS (
    SELECT 1 FROM "rate_proposal" p
    WHERE p."id" = NEW."proposalId" AND p."tenantId" = NEW."tenantId" AND p."kind" = NEW."interestType" AND p."status" = 'ONAYLANDI'
      AND p."decidedById" = NEW."approvedById" AND NEW."approvedAt" IS NOT NULL
      AND (
        (NEW."validFrom", NEW."validTo", NEW."annualRate", NEW."source", NEW."sourceRef", NEW."sourceUrl", NEW."sourceDocumentId", NEW."calculationMethod", NEW."verificationMethod",
         NEW."verifiedAt"::date, NEW."gazetteDate"::date, NULLIF(NEW."gazetteNumber", ''))
        IS NOT DISTINCT FROM
        (p."validFrom", p."validTo", p."annualRate", p."source", p."sourceRef", p."sourceUrl", p."sourceDocumentId", p."calculationMethod", p."verificationMethod",
         p."verifiedAt"::date, p."gazetteDate"::date, NULLIF(p."gazetteNumber", ''))
        OR ((NEW."validTo" < p."validFrom" OR NEW."validFrom" > p."validTo") AND EXISTS (
          SELECT 1 FROM "rate_schedule" o
          WHERE o."id" = NEW."previousRateId" AND o."tenantId" = NEW."tenantId" AND o."interestType" = NEW."interestType" AND o."status" = 'YERINE_GECILDI' AND o."approvedById" IS NOT NULL
            AND o."validFrom" <= NEW."validFrom" AND o."validTo" >= NEW."validTo" AND o."validFrom" <= p."validTo" AND o."validTo" >= p."validFrom"
            AND (NEW."annualRate", NEW."source", NEW."sourceRef", NEW."sourceUrl", NEW."sourceDocumentId", NEW."calculationMethod", NEW."verificationMethod",
                 NEW."verifiedAt"::date, NEW."gazetteDate"::date, NULLIF(NEW."gazetteNumber", ''))
                IS NOT DISTINCT FROM
                (o."annualRate", o."source", o."sourceRef", o."sourceUrl", o."sourceDocumentId", COALESCE(o."calculationMethod", 'ONCEKI_SURUMDEN'), o."verificationMethod",
                 o."verifiedAt"::date, o."gazetteDate"::date, NULLIF(o."gazetteNumber", ''))))
      )) THEN
    RAISE EXCEPTION 'rate_schedule row must come from an approved proposal' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'DOGRULANDI' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('rate-schedule-overlap:' || NEW."tenantId" || ':' || NEW."interestType", 0));
    IF EXISTS (SELECT 1 FROM "rate_schedule" WHERE "tenantId" = NEW."tenantId" AND "interestType" = NEW."interestType" AND "id" IS DISTINCT FROM OLD."id" AND "approvedById" IS NOT NULL
         AND "status" = 'DOGRULANDI' AND "validFrom" <= COALESCE(NEW."validTo", 'infinity') AND COALESCE("validTo", 'infinity') >= NEW."validFrom") THEN
      RAISE EXCEPTION 'rate_schedule approved periods cannot overlap' USING ERRCODE = 'exclusion_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
-- Ad sirasi bilincli: once "rate_schedule_approved_guard" (onayli satir degismez), sonra bu denetim calisir.
CREATE TRIGGER "rate_schedule_source_guard" BEFORE INSERT OR UPDATE ON "rate_schedule" FOR EACH ROW EXECUTE FUNCTION "guard_rate_schedule_approval_source"();

CREATE FUNCTION "guard_rate_proposal_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."amount" = 'NaN' THEN RAISE EXCEPTION 'rate_proposal amount is not a number' USING ERRCODE = 'check_violation'; END IF;
  IF NEW."sourceDocumentId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "rate_source_document" WHERE "id" = NEW."sourceDocumentId" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'rate_proposal document must belong to the same office' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = 'ONAYLANDI' AND NOT EXISTS (
    SELECT 1 FROM "User" u JOIN "Office" o ON o."tenantId" = u."tenantId" WHERE u."id" = NEW."decidedById" AND o."id" = NEW."tenantId") THEN
    RAISE EXCEPTION 'rate_proposal must be decided by a user of the office' USING ERRCODE = 'check_violation';
  END IF;
  -- Asgari giderim tutari dogrudan adaydan okunur; ayni gune iki onayli tutar dusemez. Oranlarda cakisma rate_schedule'da olculur.
  IF NEW."kind" = 'TTK_1530_ASGARI_GIDERIM' AND NEW."status" = 'ONAYLANDI' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('rate-proposal-overlap:' || NEW."tenantId" || ':' || NEW."kind", 0));
    IF EXISTS (SELECT 1 FROM "rate_proposal" WHERE "tenantId" = NEW."tenantId" AND "kind" = NEW."kind" AND "id" <> NEW."id" AND "status" = 'ONAYLANDI'
         AND "validFrom" <= NEW."validTo" AND "validTo" >= NEW."validFrom") THEN
      RAISE EXCEPTION 'rate_proposal approved periods cannot overlap' USING ERRCODE = 'exclusion_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "rate_proposal_scope" BEFORE INSERT OR UPDATE ON "rate_proposal" FOR EACH ROW EXECUTE FUNCTION "guard_rate_proposal_scope"();

-- 6) Silinemeyen kayitlar toplu bosaltilamaz.
CREATE FUNCTION "guard_record_no_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% history cannot be truncated', TG_TABLE_NAME;
END;
$$;
CREATE TRIGGER "OfficeLoss_no_truncate" BEFORE TRUNCATE ON "OfficeLoss" FOR EACH STATEMENT EXECUTE FUNCTION "guard_record_no_truncate"();
CREATE TRIGGER "UnownedExpenseTransfer_no_truncate" BEFORE TRUNCATE ON "UnownedExpenseTransfer" FOR EACH STATEMENT EXECUTE FUNCTION "guard_record_no_truncate"();
CREATE TRIGGER "CollectionFxConversion_no_truncate" BEFORE TRUNCATE ON "CollectionFxConversion" FOR EACH STATEMENT EXECUTE FUNCTION "guard_record_no_truncate"();
CREATE TRIGGER "rate_schedule_no_truncate" BEFORE TRUNCATE ON "rate_schedule" FOR EACH STATEMENT EXECUTE FUNCTION "guard_record_no_truncate"();
