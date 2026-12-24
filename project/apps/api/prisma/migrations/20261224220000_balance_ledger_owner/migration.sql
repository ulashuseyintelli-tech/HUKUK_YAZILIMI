-- FINAL R04 K2-A / K3-A. Yalnız ekler: hiçbir mevcut satıra sahip ATANMAZ, hiçbir tutar / ekstre değişmez.
ALTER TABLE "ClientStatement" ADD COLUMN "ruleVersion" INTEGER;

CREATE UNIQUE INDEX "BalanceLedger_id_tenantId_key" ON "BalanceLedger"("id", "tenantId");

CREATE TABLE "BalanceLedgerOwner" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "balanceLedgerId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "basis" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "supersedesId" TEXT,
    "reason" TEXT,
    "documentRef" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BalanceLedgerOwner_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BalanceLedgerOwner_shape_check" CHECK (
      "version" >= 1
      AND ("version" = 1) = ("supersedesId" IS NULL)
      AND CASE "basis"
        WHEN 'DOCUMENTED' THEN "reason" IS NOT NULL AND btrim("reason") <> '' AND "documentRef" IS NOT NULL AND btrim("documentRef") <> ''
        WHEN 'SOLE_CLIENT' THEN "version" = 1 AND "reason" IS NULL AND "documentRef" IS NULL
        WHEN 'SELECTED' THEN "version" = 1 AND "reason" IS NULL AND "documentRef" IS NULL
        ELSE FALSE
      END
    )
);

CREATE UNIQUE INDEX "BalanceLedgerOwner_supersedesId_key" ON "BalanceLedgerOwner"("supersedesId");
CREATE INDEX "BalanceLedgerOwner_tenantId_idx" ON "BalanceLedgerOwner"("tenantId");
CREATE INDEX "BalanceLedgerOwner_clientId_idx" ON "BalanceLedgerOwner"("clientId");
CREATE UNIQUE INDEX "BalanceLedgerOwner_balanceLedgerId_version_key" ON "BalanceLedgerOwner"("balanceLedgerId", "version");

ALTER TABLE "BalanceLedgerOwner" ADD CONSTRAINT "BalanceLedgerOwner_balanceLedgerId_tenantId_fkey" FOREIGN KEY ("balanceLedgerId", "tenantId") REFERENCES "BalanceLedger"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
-- Ertelenmiş denetim: büro silinirken müvekkil ve defter satırları aynı işlemde gider; tek başına müvekkil silme commit'te reddedilir.
ALTER TABLE "BalanceLedgerOwner" ADD CONSTRAINT "BalanceLedgerOwner_clientId_tenantId_fkey" FOREIGN KEY ("clientId", "tenantId") REFERENCES "Client"("id", "tenantId") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- Kayıt değiştirilemez ve tek başına silinemez; yalnız defter satırının kendisi silinince birlikte gider.
CREATE FUNCTION "guard_balance_ledger_owner_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "BalanceLedger" WHERE "id" = OLD."balanceLedgerId") THEN
      RAISE EXCEPTION 'BalanceLedgerOwner history cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'BalanceLedgerOwner is immutable'; END IF;
  -- Düzeltme, aynı satırın bir önceki sürümünü göstermelidir.
  IF NEW."supersedesId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "BalanceLedgerOwner" WHERE "id" = NEW."supersedesId" AND "balanceLedgerId" = NEW."balanceLedgerId" AND "version" = NEW."version" - 1
  ) THEN
    RAISE EXCEPTION 'BalanceLedgerOwner correction must follow the previous version';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "BalanceLedgerOwner_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "BalanceLedgerOwner" FOR EACH ROW EXECUTE FUNCTION "guard_balance_ledger_owner_immutable"();
