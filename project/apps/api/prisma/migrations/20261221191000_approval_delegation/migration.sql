-- F05: yalnız karar devri. Önceki uygulama bu tabloyu kullanmaz.
-- CreateTable
CREATE TABLE "ApprovalDelegation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "delegatorUserId" TEXT NOT NULL,
    "delegateUserId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "actionCodes" TEXT[] NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delegatorProof" TEXT NOT NULL,
    "delegateProof" TEXT NOT NULL,

    CONSTRAINT "ApprovalDelegation_parties_check" CHECK (
        "createdById" = "delegatorUserId" AND "delegateUserId" <> "delegatorUserId"
    ),
    CONSTRAINT "ApprovalDelegation_window_check" CHECK ("startsAt" < "endsAt"),
    CONSTRAINT "ApprovalDelegation_revoke_check" CHECK (("revokedAt" IS NULL) = ("revokedById" IS NULL)),
    CONSTRAINT "ApprovalDelegation_action_check" CHECK (
        cardinality("actionCodes") BETWEEN 1 AND 2 AND array_ndims("actionCodes") = 1
        AND array_position("actionCodes", NULL) IS NULL
        AND "actionCodes" <@ ARRAY['EXPENSE_REQUEST_SEND','CHANGE_STATUS']::TEXT[]
        AND (cardinality("actionCodes") = 1 OR "actionCodes" @> ARRAY['EXPENSE_REQUEST_SEND','CHANGE_STATUS']::TEXT[])
    ),
    CONSTRAINT "ApprovalDelegation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ApprovalDelegation_tenantId_delegateUserId_endsAt_idx" ON "ApprovalDelegation"("tenantId", "delegateUserId", "endsAt");

-- CreateIndex
CREATE INDEX "ApprovalDelegation_tenantId_delegatorUserId_endsAt_idx" ON "ApprovalDelegation"("tenantId", "delegatorUserId", "endsAt");

-- AddForeignKey
ALTER TABLE "ApprovalDelegation" ADD CONSTRAINT "ApprovalDelegation_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Office"("tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ApprovalDelegation" ADD CONSTRAINT "ApprovalDelegation_tenantId_delegatorUserId_fkey" FOREIGN KEY ("tenantId", "delegatorUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ApprovalDelegation" ADD CONSTRAINT "ApprovalDelegation_tenantId_delegateUserId_fkey" FOREIGN KEY ("tenantId", "delegateUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ApprovalDelegation" ADD CONSTRAINT "ApprovalDelegation_tenantId_revokedById_fkey" FOREIGN KEY ("tenantId", "revokedById") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
