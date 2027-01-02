-- Teblig gunu uyarisinin kaynagi tebligat satiri ya da 89 ihbarnamesidir: 'THIRD_PARTY:<ucuncu kisi>:<asama>' (task/service-date-warning.ts,
-- noticeWarningSource). Onceki kural yalniz tebligati taniyordu; 89 teblig gunu duzeltmesi reddediliyordu. Ayni buro ve ayni dosya sarti iki
-- kaynakta da surer. Yalniz islev govdesi degisir; tablo, tetik ve satir degismez.
CREATE OR REPLACE FUNCTION "guard_task_service_date_warning_scope"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Task" t JOIN "Tebligat" n ON n."tenantId" = t."tenantId" AND n."caseId" = t."caseId"
       WHERE t."id" = NEW."taskId" AND n."id" = NEW."tebligatId" AND t."tenantId" = NEW."tenantId")
     AND NOT EXISTS (SELECT 1 FROM "Task" t JOIN "CaseDebtor" d ON d."caseId" = t."caseId" JOIN "ThirdParty" p ON p."caseDebtorId" = d."id" AND p."tenantId" = t."tenantId"
       WHERE t."id" = NEW."taskId" AND t."tenantId" = NEW."tenantId"
         AND NEW."tebligatId" IN ('THIRD_PARTY:' || p."id" || ':89_1', 'THIRD_PARTY:' || p."id" || ':89_2', 'THIRD_PARTY:' || p."id" || ':89_3')) THEN
    RAISE EXCEPTION 'TaskServiceDateWarning must belong to the same tenant and the same case' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
