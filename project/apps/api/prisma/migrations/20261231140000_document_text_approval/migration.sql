-- Belge metni onayi (owner kararlari 31.12.2026, sorular 11, 12-A, 19-A, 43): onay tek metnin tek surumune verilir; metin degisirse duser.
-- Yalniz yeni tablo, islev ve tetikleyici. Mevcut satira dokunmaz; mevcut enum degismez.
CREATE TABLE "DocumentTextApproval" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "textKey" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "decision" TEXT NOT NULL,
  "fullText" TEXT NOT NULL,
  "note" TEXT,
  "decidedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DocumentTextApproval_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DocumentTextApproval_decision_check" CHECK ("decision" IN ('ONAY', 'GERI_ALMA')),
  CONSTRAINT "DocumentTextApproval_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "DocumentTextApproval_tenantId_textKey_createdAt_idx" ON "DocumentTextApproval"("tenantId", "textKey", "createdAt");

-- Karar kaydi degistirilemez ve tek basina silinemez; yalniz buro silinince birlikte gider. Karari veren ayni buronun hesabidir.
CREATE FUNCTION "guard_document_text_approval_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'DocumentTextApproval is immutable'; END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "Tenant" WHERE "id" = OLD."tenantId") THEN
      RAISE EXCEPTION 'DocumentTextApproval history cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."decidedById" AND "tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'DocumentTextApproval decision must belong to a user of the tenant';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "DocumentTextApproval_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "DocumentTextApproval" FOR EACH ROW EXECUTE FUNCTION "guard_document_text_approval_immutable"();

CREATE FUNCTION "guard_document_text_approval_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'DocumentTextApproval history cannot be truncated';
END;
$$;
CREATE TRIGGER "DocumentTextApproval_no_truncate" BEFORE TRUNCATE ON "DocumentTextApproval" FOR EACH STATEMENT EXECUTE FUNCTION "guard_document_text_approval_truncate"();
