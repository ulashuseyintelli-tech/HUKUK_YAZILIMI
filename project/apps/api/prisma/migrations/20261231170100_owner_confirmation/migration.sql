-- S35-A / S36: tatil takvimi onayi ile hukukcu incelemesinin (adres tablosu 1. ve 29. satir, ilam alanlari) sonucu.
-- Karari yalniz yetkili kisi ekrandan yazar; bu dosya hicbir onay ya da teyit satiri EKLEMEZ.
CREATE TABLE "OwnerConfirmation" (
  "id" TEXT NOT NULL,
  "sequence" SERIAL NOT NULL,
  "tenantId" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "contentHash" TEXT NOT NULL,
  "content" JSONB NOT NULL,
  "decision" TEXT NOT NULL,
  "note" TEXT,
  "decidedById" TEXT NOT NULL,
  "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OwnerConfirmation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OwnerConfirmation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "OwnerConfirmation_decision_check" CHECK ("decision" IN ('CONFIRMED', 'REJECTED'))
);
CREATE INDEX "OwnerConfirmation_tenantId_subject_sequence_idx" ON "OwnerConfirmation"("tenantId", "subject", "sequence");

-- Kayit degistirilemez; yeni karar yeni satirdir. Yalniz buronun kendisi silinince birlikte gider.
CREATE FUNCTION "guard_owner_confirmation_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'OwnerConfirmation history cannot be truncated'; END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'OwnerConfirmation is immutable'; END IF;
  IF EXISTS (SELECT 1 FROM "Tenant" WHERE "id" = OLD."tenantId") THEN
    RAISE EXCEPTION 'OwnerConfirmation history cannot be deleted';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "OwnerConfirmation_immutable" BEFORE UPDATE OR DELETE ON "OwnerConfirmation" FOR EACH ROW EXECUTE FUNCTION "guard_owner_confirmation_immutable"();
CREATE TRIGGER "OwnerConfirmation_no_truncate" BEFORE TRUNCATE ON "OwnerConfirmation" FOR EACH STATEMENT EXECUTE FUNCTION "guard_owner_confirmation_immutable"();
