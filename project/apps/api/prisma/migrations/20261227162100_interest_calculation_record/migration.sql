-- K-14: belge ya da rapor uretilirken faiz hesabinin girdisi, kullanilan oran satirlari, surumler ve sonuc degistirilemez saklanir.
-- Yalniz yeni tablo. Eski "interest_calculation_log" kullanilmaz: guncellenebilir, toplu silinir, surum ve oran satiri tutmaz.
CREATE TABLE "InterestCalculationRecord" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "calculationDate" DATE NOT NULL,
  "purpose" TEXT NOT NULL,
  "referenceId" TEXT,
  "status" TEXT NOT NULL,
  "engineVersion" TEXT,
  "ruleVersion" TEXT,
  "rateTableVersion" TEXT,
  "input" JSONB NOT NULL,
  "rateRows" JSONB NOT NULL,
  "result" JSONB NOT NULL,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InterestCalculationRecord_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InterestCalculationRecord_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "InterestCalculationRecord_tenantId_caseId_createdAt_idx" ON "InterestCalculationRecord"("tenantId", "caseId", "createdAt");

-- Kayit degistirilemez ve tek basina silinemez; yalniz dosyanin kendisi silinince birlikte gider. Kiraci, dosyanin kiracisidir.
CREATE FUNCTION "guard_interest_calculation_record_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'InterestCalculationRecord is immutable'; END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "Case" WHERE "id" = OLD."caseId") THEN
      RAISE EXCEPTION 'InterestCalculationRecord history cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "Case" WHERE "id" = NEW."caseId" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'InterestCalculationRecord tenant must match the case';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "InterestCalculationRecord_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "InterestCalculationRecord" FOR EACH ROW EXECUTE FUNCTION "guard_interest_calculation_record_immutable"();
