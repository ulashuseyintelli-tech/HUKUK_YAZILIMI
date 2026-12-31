-- Owner kararı 31.12.2026, S33 (A). Yalnız ekler: var olan bakiye, avans hareketi, gider ve masraf talebi değişmez; geçmiş taranmaz.

-- Büronun üstlendiği avans eksiği: belgeli, gerekçeli, iki farklı kişinin işlemi.
CREATE TABLE "OfficeLoss" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "differenceBefore" DECIMAL(15,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "documentRef" TEXT NOT NULL,
    "approvalRequestId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OfficeLoss_pkey" PRIMARY KEY ("id"),
    -- Zarar, o günkü eksikten büyük olamaz; fazla bakiye (artı fark) zarar yazılamaz.
    CONSTRAINT "OfficeLoss_shape_check" CHECK (
      "amount" > 0 AND "differenceBefore" + "amount" <= 0 AND btrim("currency") <> '' AND btrim("reason") <> '' AND btrim("documentRef") <> '' AND "createdById" <> "approvedById"
    )
);
CREATE UNIQUE INDEX "OfficeLoss_approvalRequestId_key" ON "OfficeLoss"("approvalRequestId");
CREATE INDEX "OfficeLoss_tenantId_idx" ON "OfficeLoss"("tenantId");
CREATE INDEX "OfficeLoss_caseId_idx" ON "OfficeLoss"("caseId");
ALTER TABLE "OfficeLoss" ADD CONSTRAINT "OfficeLoss_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- NO ACTION: dosya tek başına silinemez; büro kaydı bütünüyle silinirken denetim deyim sonunda yapılır.
ALTER TABLE "OfficeLoss" ADD CONSTRAINT "OfficeLoss_caseId_tenantId_fkey" FOREIGN KEY ("caseId", "tenantId") REFERENCES "Case"("id", "tenantId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Sahibi bekleyen giderin aktarımı: gider başına tek kayıt; müvekkile aktarımda doğan masraf talebi yazılır.
CREATE TABLE "UnownedExpenseTransfer" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "unownedExpenseId" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "expenseRequestId" TEXT,
    "reason" TEXT NOT NULL,
    "documentRef" TEXT NOT NULL,
    "approvalRequestId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnownedExpenseTransfer_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "UnownedExpenseTransfer_shape_check" CHECK (
      (("target" = 'CLIENT' AND "expenseRequestId" IS NOT NULL) OR ("target" = 'OFFICE' AND "expenseRequestId" IS NULL))
      AND btrim("reason") <> '' AND btrim("documentRef") <> '' AND "createdById" <> "approvedById"
    )
);
CREATE UNIQUE INDEX "UnownedExpenseTransfer_unownedExpenseId_key" ON "UnownedExpenseTransfer"("unownedExpenseId");
CREATE UNIQUE INDEX "UnownedExpenseTransfer_expenseRequestId_key" ON "UnownedExpenseTransfer"("expenseRequestId");
CREATE UNIQUE INDEX "UnownedExpenseTransfer_approvalRequestId_key" ON "UnownedExpenseTransfer"("approvalRequestId");
CREATE INDEX "UnownedExpenseTransfer_tenantId_idx" ON "UnownedExpenseTransfer"("tenantId");
ALTER TABLE "UnownedExpenseTransfer" ADD CONSTRAINT "UnownedExpenseTransfer_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UnownedExpenseTransfer" ADD CONSTRAINT "UnownedExpenseTransfer_unownedExpenseId_fkey" FOREIGN KEY ("unownedExpenseId") REFERENCES "UnownedExpense"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "UnownedExpenseTransfer" ADD CONSTRAINT "UnownedExpenseTransfer_expenseRequestId_fkey" FOREIGN KEY ("expenseRequestId") REFERENCES "ExpenseRequest"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Kayıtlar değiştirilemez ve silinemez; yalnız büro kaydının kendisi silinince birlikte gider.
CREATE FUNCTION "guard_office_finance_record"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION '% is immutable', TG_TABLE_NAME; END IF;
  IF EXISTS (SELECT 1 FROM "Tenant" WHERE "id" = OLD."tenantId") THEN
    RAISE EXCEPTION '% history cannot be deleted', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "OfficeLoss_guard" BEFORE UPDATE OR DELETE ON "OfficeLoss" FOR EACH ROW EXECUTE FUNCTION "guard_office_finance_record"();
CREATE TRIGGER "UnownedExpenseTransfer_guard" BEFORE UPDATE OR DELETE ON "UnownedExpenseTransfer" FOR EACH ROW EXECUTE FUNCTION "guard_office_finance_record"();
