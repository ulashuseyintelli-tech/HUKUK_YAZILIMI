-- Owner kararı 27.12.2026, soru 12 (A). Yalnız ekler: hiçbir mahsup kendiliğinden AYRILMAZ, hiçbir tutar / bakiye / ekstre değişmez.
CREATE TABLE "AdvanceOffsetSplit" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "balanceLedgerId" TEXT NOT NULL,
    "closedAmount" DECIMAL(15,2) NOT NULL,
    "freeAmount" DECIMAL(15,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "documentRef" TEXT NOT NULL,
    "clientNamedInDocument" BOOLEAN NOT NULL,
    "supportingDocumentRef" TEXT,
    "approvalRequestId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdvanceOffsetSplit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AdvanceOffsetSplit_shape_check" CHECK (
      "closedAmount" >= 0 AND "freeAmount" >= 0 AND "closedAmount" + "freeAmount" > 0
      AND btrim("reason") <> '' AND btrim("documentRef") <> '' AND "createdById" <> "approvedById"
      AND ("clientNamedInDocument" OR ("supportingDocumentRef" IS NOT NULL AND "supportingDocumentRef" <> "documentRef"))
    )
);

-- Bir mahsup en çok bir kez ayrılır: serbest kısım bakiyeye ikinci kez eklenemez.
CREATE UNIQUE INDEX "AdvanceOffsetSplit_balanceLedgerId_tenantId_key" ON "AdvanceOffsetSplit"("balanceLedgerId", "tenantId");
CREATE UNIQUE INDEX "AdvanceOffsetSplit_approvalRequestId_key" ON "AdvanceOffsetSplit"("approvalRequestId");
CREATE INDEX "AdvanceOffsetSplit_tenantId_idx" ON "AdvanceOffsetSplit"("tenantId");

ALTER TABLE "AdvanceOffsetSplit" ADD CONSTRAINT "AdvanceOffsetSplit_balanceLedgerId_tenantId_fkey" FOREIGN KEY ("balanceLedgerId", "tenantId") REFERENCES "BalanceLedger"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Kayıt değiştirilemez ve tek başına silinemez; yalnız defter satırının kendisi silinince birlikte gider.
CREATE FUNCTION "guard_advance_offset_split"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM "BalanceLedger" WHERE "id" = OLD."balanceLedgerId") THEN
      RAISE EXCEPTION 'AdvanceOffsetSplit history cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'AdvanceOffsetSplit is immutable'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "BalanceLedger" WHERE "id" = NEW."balanceLedgerId" AND "type" = 'CREDIT' AND "source" LIKE 'disposition\_line%'
      AND "amount" = NEW."closedAmount" + NEW."freeAmount"
  ) THEN
    RAISE EXCEPTION 'AdvanceOffsetSplit must match the offset amount';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "AdvanceOffsetSplit_guard" BEFORE INSERT OR UPDATE OR DELETE ON "AdvanceOffsetSplit" FOR EACH ROW EXECUTE FUNCTION "guard_advance_offset_split"();
