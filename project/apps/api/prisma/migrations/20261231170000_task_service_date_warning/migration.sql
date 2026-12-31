-- S35-A: teblig gunu duzeltilince ayni dosyanin acik ve vadeli gorevlerine uyari yazilir. Gorevin vadesi degismez.
-- Yalniz yeni tablo; mevcut satirlara dokunmaz.
CREATE TABLE "TaskServiceDateWarning" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "taskId" TEXT NOT NULL,
  "tebligatId" TEXT NOT NULL,
  "previousDay" DATE NOT NULL,
  "newDay" DATE,
  "taskDueDate" TIMESTAMP(3) NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  "resolvedById" TEXT,
  "resolution" TEXT,
  CONSTRAINT "TaskServiceDateWarning_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TaskServiceDateWarning_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "TaskServiceDateWarning_resolution_check" CHECK (
    ("resolvedAt" IS NULL AND "resolvedById" IS NULL AND "resolution" IS NULL)
    OR ("resolvedAt" IS NOT NULL AND "resolvedById" IS NOT NULL AND "resolution" IN ('SEEN', 'REPLACED', 'REVERTED'))
  )
);
CREATE INDEX "TaskServiceDateWarning_tenantId_taskId_resolvedAt_idx" ON "TaskServiceDateWarning"("tenantId", "taskId", "resolvedAt");
CREATE INDEX "TaskServiceDateWarning_taskId_idx" ON "TaskServiceDateWarning"("taskId");
CREATE INDEX "TaskServiceDateWarning_tenantId_tebligatId_idx" ON "TaskServiceDateWarning"("tenantId", "tebligatId");
