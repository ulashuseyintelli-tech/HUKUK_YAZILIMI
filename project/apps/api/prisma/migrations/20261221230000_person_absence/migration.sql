BEGIN;

-- text eşitliği ve tarih aralığı çakışmasını aynı dışlama kısıtında uygula.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE "PersonAbsence" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "lawyerId" TEXT,
    "staffMemberId" TEXT,
    "startsAt" DATE NOT NULL,
    "endsAt" DATE,
    "substituteUserId" TEXT,
    "createdById" TEXT NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PersonAbsence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PersonAbsence_one_card" CHECK (num_nonnulls("lawyerId", "staffMemberId") = 1),
    CONSTRAINT "PersonAbsence_valid_period" CHECK (
      "startsAt" BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'
      AND ("endsAt" IS NULL OR ("endsAt" > "startsAt" AND "endsAt" <= DATE '9999-12-31'))
    ),
    CONSTRAINT "PersonAbsence_cancellation_pair" CHECK (("cancelledAt" IS NULL) = ("cancelledById" IS NULL)),
    CONSTRAINT "PersonAbsence_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Office"("tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PersonAbsence_lawyerId_tenantId_fkey" FOREIGN KEY ("lawyerId", "tenantId") REFERENCES "Lawyer"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PersonAbsence_staffMemberId_fkey" FOREIGN KEY ("staffMemberId") REFERENCES "StaffMember"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PersonAbsence_substituteUserId_tenantId_fkey" FOREIGN KEY ("substituteUserId", "tenantId") REFERENCES "User"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PersonAbsence_createdById_tenantId_fkey" FOREIGN KEY ("createdById", "tenantId") REFERENCES "User"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PersonAbsence_cancelledById_tenantId_fkey" FOREIGN KEY ("cancelledById", "tenantId") REFERENCES "User"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PersonAbsence_lawyer_overlap" EXCLUDE USING gist (
      "lawyerId" WITH =, daterange("startsAt", "endsAt", '[)') WITH &&
    ) WHERE ("lawyerId" IS NOT NULL AND "cancelledAt" IS NULL),
    CONSTRAINT "PersonAbsence_staff_overlap" EXCLUDE USING gist (
      "staffMemberId" WITH =, daterange("startsAt", "endsAt", '[)') WITH &&
    ) WHERE ("staffMemberId" IS NOT NULL AND "cancelledAt" IS NULL)
);

CREATE INDEX "PersonAbsence_tenantId_lawyerId_startsAt_idx" ON "PersonAbsence" ("tenantId", "lawyerId", "startsAt");
CREATE INDEX "PersonAbsence_tenantId_staffMemberId_startsAt_idx" ON "PersonAbsence" ("tenantId", "staffMemberId", "startsAt");

-- StaffMember üzerinde birleşik benzersiz anahtar yok. Yeni kayıt için mevcut
-- kartın kiracısını ve varsa açık büro bağını doğrula. Eski tablolara yazılmaz.
CREATE FUNCTION "checkPersonAbsenceOffice"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."staffMemberId" IS NOT NULL THEN
        PERFORM 1 FROM "StaffMember" AS s JOIN "Office" AS o ON o."tenantId" = s."tenantId"
          WHERE s.id = NEW."staffMemberId" AND s."tenantId" = NEW."tenantId"
            AND (s."officeId" IS NULL OR s."officeId" = o.id) FOR SHARE OF s;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'PersonAbsence_staff_office' USING ERRCODE = '23514', CONSTRAINT = 'PersonAbsence_staff_office';
        END IF;
    ELSIF NEW."lawyerId" IS NOT NULL THEN
        PERFORM 1 FROM "Lawyer" AS l JOIN "Office" AS o ON o."tenantId" = l."tenantId"
          WHERE l.id = NEW."lawyerId" AND l."tenantId" = NEW."tenantId"
            AND (l."officeId" IS NULL OR l."officeId" = o.id) FOR SHARE OF l;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'PersonAbsence_lawyer_office' USING ERRCODE = '23514', CONSTRAINT = 'PersonAbsence_lawyer_office';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "PersonAbsence_office_check" BEFORE INSERT OR UPDATE ON "PersonAbsence"
FOR EACH ROW EXECUTE FUNCTION "checkPersonAbsenceOffice"();

COMMIT;
