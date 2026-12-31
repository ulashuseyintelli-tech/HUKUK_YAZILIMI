-- S1-S2: ikinci mali yetkilinin atanma ve görevden alınma geçmişi. Yalnız yeni tablo; var olan satır ve sütun değişmez, veri yazılmaz.
-- Satır değiştirilemez ve silinemez; gerekçesiz satır yazılamaz.
CREATE TABLE "FinanceAuthorityChange" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "permissionKey" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "subjectUserId" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "reopenedApprovals" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FinanceAuthorityChange_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FinanceAuthorityChange_action_check" CHECK ("action" IN ('ASSIGNED', 'REMOVED')),
  CONSTRAINT "FinanceAuthorityChange_reason_check" CHECK (btrim("reason") <> '')
);
CREATE INDEX "FinanceAuthorityChange_tenantId_createdAt_idx" ON "FinanceAuthorityChange" ("tenantId", "createdAt");

CREATE FUNCTION "guard_finance_authority_change_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'FinanceAuthorityChange is append-only';
END;
$$;
CREATE TRIGGER "FinanceAuthorityChange_append_only" BEFORE UPDATE OR DELETE ON "FinanceAuthorityChange"
  FOR EACH ROW EXECUTE FUNCTION "guard_finance_authority_change_append_only"();
CREATE TRIGGER "FinanceAuthorityChange_no_truncate" BEFORE TRUNCATE ON "FinanceAuthorityChange"
  FOR EACH STATEMENT EXECUTE FUNCTION "guard_finance_authority_change_append_only"();
