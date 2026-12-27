-- Owner kararı 27.12.2026, soru 14 (A). Yalnız ekler: var olan hiçbir gider, avans, borç ya da dosya değişmez; geçmiş taranmaz.
CREATE TABLE "UnownedExpense" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "expenseDate" DATE NOT NULL,
    "description" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "documentRef" TEXT NOT NULL,
    "approvalRequestId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnownedExpense_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UnownedExpense_shape_check" CHECK (
      "amount" > 0 AND btrim("currency") <> '' AND btrim("description") <> '' AND btrim("reason") <> '' AND btrim("documentRef") <> '' AND "createdById" <> "approvedById"
    )
);

-- Aynı evrakın aynı günkü aynı tutarı bir kez kaydedilir.
CREATE UNIQUE INDEX "UnownedExpense_same_receipt_key" ON "UnownedExpense"("tenantId", "caseId", "documentRef", "expenseDate", "amount", "currency");
CREATE UNIQUE INDEX "UnownedExpense_approvalRequestId_key" ON "UnownedExpense"("approvalRequestId");
CREATE INDEX "UnownedExpense_caseId_idx" ON "UnownedExpense"("caseId");

ALTER TABLE "UnownedExpense" ADD CONSTRAINT "UnownedExpense_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- NO ACTION: dosya tek başına silinemez; büro kaydı bütünüyle silinirken denetim deyim sonunda yapılır.
ALTER TABLE "UnownedExpense" ADD CONSTRAINT "UnownedExpense_caseId_tenantId_fkey" FOREIGN KEY ("caseId", "tenantId") REFERENCES "Case"("id", "tenantId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Kayıt değiştirilemez ve silinemez; yalnız büro kaydının kendisi silinince birlikte gider.
CREATE FUNCTION "guard_unowned_expense"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'UnownedExpense is immutable'; END IF;
  IF EXISTS (SELECT 1 FROM "Tenant" WHERE "id" = OLD."tenantId") THEN
    RAISE EXCEPTION 'UnownedExpense history cannot be deleted';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "UnownedExpense_guard" BEFORE UPDATE OR DELETE ON "UnownedExpense" FOR EACH ROW EXECUTE FUNCTION "guard_unowned_expense"();
