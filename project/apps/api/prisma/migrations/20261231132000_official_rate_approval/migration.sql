-- S3-B, S29: resmî oran yalnız kaynak belgeli aday olarak hazırlanır ve onayla yürürlüğe girer. Yalnız ekler; var olan satır değişmez, veri yazılmaz.
ALTER TABLE "rate_schedule"
  ADD COLUMN "calculationMethod" TEXT,
  ADD COLUMN "sourceDocumentId" TEXT,
  ADD COLUMN "proposalId" TEXT,
  ADD COLUMN "approvedById" TEXT,
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "previousRateId" TEXT,
  ADD COLUMN "changeReason" TEXT;

-- Kaynak belgesi, özetiyle birlikte veritabanında saklanır: oran satırıyla aynı yedekte kalır, sonradan değiştirilemez.
CREATE TABLE "rate_source_document" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "fileName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sha256" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "content" BYTEA NOT NULL,
  "sourceUrl" TEXT,
  "addedBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "rate_source_document_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rate_source_document_size_check" CHECK ("sizeBytes" > 0 AND octet_length("content") = "sizeBytes")
);
CREATE UNIQUE INDEX "rate_source_document_tenantId_sha256_key" ON "rate_source_document" ("tenantId", "sha256");

CREATE TABLE "rate_proposal" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "validFrom" TIMESTAMP(3) NOT NULL,
  "validTo" TIMESTAMP(3) NOT NULL,
  "annualRate" DECIMAL(10,6),
  "amount" DECIMAL(18,2),
  "source" TEXT NOT NULL,
  "sourceRef" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "gazetteDate" TIMESTAMP(3),
  "gazetteNumber" TEXT,
  "verifiedAt" TIMESTAMP(3) NOT NULL,
  "verificationMethod" TEXT NOT NULL,
  "calculationMethod" TEXT NOT NULL,
  "sourceDocumentId" TEXT,
  "previousVersionId" TEXT,
  "origin" TEXT NOT NULL,
  "preparedBy" TEXT NOT NULL,
  "preparedReason" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "status" TEXT NOT NULL DEFAULT 'BEKLIYOR',
  "decidedById" TEXT,
  "decidedAt" TIMESTAMP(3),
  "decisionReason" TEXT,
  "supersededById" TEXT,
  CONSTRAINT "rate_proposal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rate_proposal_sourceDocumentId_fkey" FOREIGN KEY ("sourceDocumentId") REFERENCES "rate_source_document" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "rate_proposal_period_check" CHECK ("validTo" >= "validFrom"),
  CONSTRAINT "rate_proposal_value_check" CHECK (
    CASE WHEN "kind" = 'TTK_1530_ASGARI_GIDERIM' THEN "amount" > 0 AND "amount" IS NOT NULL AND "annualRate" IS NULL
         ELSE "annualRate" > 0 AND "annualRate" < 1 AND "annualRate" IS NOT NULL AND "amount" IS NULL END),
  CONSTRAINT "rate_proposal_status_check" CHECK ("status" IN ('BEKLIYOR', 'ONAYLANDI', 'REDDEDILDI', 'GECERSIZ', 'YERINE_GECILDI')),
  -- Karar verilmiş kayıt: karar veren, gün ve gerekçe; onayda ayrıca kaynak belgesi
  CONSTRAINT "rate_proposal_decision_check" CHECK (
    "status" = 'BEKLIYOR' OR ("decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL AND btrim("decisionReason") <> '' AND "decisionReason" IS NOT NULL
      AND ("status" NOT IN ('ONAYLANDI', 'YERINE_GECILDI') OR "sourceDocumentId" IS NOT NULL)))
);
CREATE INDEX "rate_proposal_tenantId_kind_status_validFrom_idx" ON "rate_proposal" ("tenantId", "kind", "status", "validFrom");

CREATE FUNCTION "guard_rate_source_document_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rate_source_document is append-only';
END;
$$;
CREATE TRIGGER "rate_source_document_append_only" BEFORE UPDATE OR DELETE ON "rate_source_document"
  FOR EACH ROW EXECUTE FUNCTION "guard_rate_source_document_append_only"();
CREATE TRIGGER "rate_source_document_no_truncate" BEFORE TRUNCATE ON "rate_source_document"
  FOR EACH STATEMENT EXECUTE FUNCTION "guard_rate_source_document_append_only"();

-- Adayın değeri, dönemi ve kaynağı hiç değişmez. Belge yalnız karar beklerken eklenir. Karar bir kez verilir;
-- onaylı tutar yalnız "yerine geçildi" diye işaretlenebilir. Satır silinemez.
CREATE FUNCTION "guard_rate_proposal"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'rate_proposal cannot be deleted';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['sourceDocumentId', 'status', 'decidedById', 'decidedAt', 'decisionReason', 'supersededById'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['sourceDocumentId', 'status', 'decidedById', 'decidedAt', 'decisionReason', 'supersededById']) THEN
    RAISE EXCEPTION 'rate_proposal content is immutable';
  END IF;
  IF OLD."status" <> 'BEKLIYOR' AND NOT (OLD."status" = 'ONAYLANDI' AND NEW."status" = 'YERINE_GECILDI' AND NEW."supersededById" IS NOT NULL
     AND NEW."sourceDocumentId" = OLD."sourceDocumentId" AND NEW."decidedById" = OLD."decidedById" AND NEW."decidedAt" = OLD."decidedAt"
     AND NEW."decisionReason" = OLD."decisionReason") THEN
    RAISE EXCEPTION 'rate_proposal decision is final';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "rate_proposal_guard" BEFORE UPDATE OR DELETE ON "rate_proposal" FOR EACH ROW EXECUTE FUNCTION "guard_rate_proposal"();
CREATE TRIGGER "rate_proposal_no_truncate" BEFORE TRUNCATE ON "rate_proposal" FOR EACH STATEMENT EXECUTE FUNCTION "guard_rate_proposal"();

-- Onayla yazılmış oran satırı: değeri, dönemi ve onay bilgisi değişmez, satır silinemez. Bu migration'dan önceki satırlar etkilenmez.
CREATE FUNCTION "guard_rate_schedule_approved"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'approved rate_schedule row cannot be deleted';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'supersededById']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'supersededById'])
     OR (OLD."status" = 'YERINE_GECILDI' AND NEW."status" IS DISTINCT FROM OLD."status") THEN
    RAISE EXCEPTION 'approved rate_schedule row is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "rate_schedule_approved_guard" BEFORE UPDATE OR DELETE ON "rate_schedule"
  FOR EACH ROW WHEN (OLD."proposalId" IS NOT NULL) EXECUTE FUNCTION "guard_rate_schedule_approved"();
