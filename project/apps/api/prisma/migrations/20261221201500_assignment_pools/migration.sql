-- Only new pool tables. No updates to existing tasks, users or offices.
BEGIN;

-- CreateTable
CREATE TABLE "AssignmentPool" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "lastMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssignmentPool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssignmentPoolMember" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "poolId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "proof" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssignmentPoolMember_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AssignmentPool_tenantId_id_key" ON "AssignmentPool"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AssignmentPool_tenantId_nameKey_key" ON "AssignmentPool"("tenantId", "nameKey");

-- CreateIndex
CREATE INDEX "AssignmentPoolMember_tenantId_userId_isActive_idx" ON "AssignmentPoolMember"("tenantId", "userId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "AssignmentPoolMember_tenantId_poolId_id_key" ON "AssignmentPoolMember"("tenantId", "poolId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AssignmentPoolMember_tenantId_poolId_userId_key" ON "AssignmentPoolMember"("tenantId", "poolId", "userId");

-- AddForeignKey
ALTER TABLE "AssignmentPool" ADD CONSTRAINT "AssignmentPool_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Office"("tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AssignmentPool" ADD CONSTRAINT "AssignmentPool_tenantId_id_lastMemberId_fkey" FOREIGN KEY ("tenantId", "id", "lastMemberId") REFERENCES "AssignmentPoolMember"("tenantId", "poolId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AssignmentPoolMember" ADD CONSTRAINT "AssignmentPoolMember_tenantId_poolId_fkey" FOREIGN KEY ("tenantId", "poolId") REFERENCES "AssignmentPool"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AssignmentPoolMember" ADD CONSTRAINT "AssignmentPoolMember_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "AssignmentPool" ADD CONSTRAINT "AssignmentPool_name_check"
  CHECK (length(btrim("name")) > 0 AND length(btrim("nameKey")) > 0 AND "version" > 0);
ALTER TABLE "AssignmentPoolMember" ADD CONSTRAINT "AssignmentPoolMember_position_check"
  CHECK ("position" >= 0 AND length("proof") > 0);

-- Removed members may retain their former position for cursor continuity.
CREATE UNIQUE INDEX "AssignmentPoolMember_active_position"
  ON "AssignmentPoolMember" ("tenantId", "poolId", "position") WHERE "isActive";

COMMIT;
