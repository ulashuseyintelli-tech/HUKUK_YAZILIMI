-- Oran satırının kaynağı ve doğrulaması + değişiklik geçmişi. Yalnız ekler: var olan satır değişmez, geçmişe veri yazılmaz.
ALTER TABLE "rate_schedule"
  ADD COLUMN "sourceUrl" TEXT,
  ADD COLUMN "gazetteDate" TIMESTAMP(3),
  ADD COLUMN "gazetteNumber" TEXT,
  ADD COLUMN "verifiedAt" TIMESTAMP(3),
  ADD COLUMN "verificationMethod" TEXT,
  ADD COLUMN "status" TEXT,
  ADD COLUMN "supersededById" TEXT;

-- Aynı büro, tür ve başlangıç için en çok bir doğrulanmış satır. Eski satırların status alanı boştur, dizine girmez.
CREATE UNIQUE INDEX "rate_schedule_verified_start_key" ON "rate_schedule" ("tenantId", "interestType", "validFrom") WHERE "status" = 'DOGRULANDI';

CREATE TABLE "rate_schedule_history" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "rateId" TEXT NOT NULL,
  "interestType" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "validFrom" TIMESTAMP(3) NOT NULL,
  "validTo" TIMESTAMP(3),
  "annualRate" DECIMAL(10,6) NOT NULL,
  "sourceRef" TEXT,
  "sourceUrl" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "verificationMethod" TEXT,
  "versionHash" TEXT NOT NULL,
  "relatedRateId" TEXT,
  "reason" TEXT,
  "actor" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "rate_schedule_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "rate_schedule_history_tenantId_interestType_createdAt_idx" ON "rate_schedule_history" ("tenantId", "interestType", "createdAt");
CREATE INDEX "rate_schedule_history_rateId_idx" ON "rate_schedule_history" ("rateId");

CREATE FUNCTION "guard_rate_schedule_history_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rate_schedule_history is append-only';
END;
$$;
CREATE TRIGGER "rate_schedule_history_append_only" BEFORE UPDATE OR DELETE ON "rate_schedule_history"
  FOR EACH ROW EXECUTE FUNCTION "guard_rate_schedule_history_append_only"();
