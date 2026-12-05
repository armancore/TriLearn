-- Student applications name their department as text. Link them to the
-- department so a rename carries over to them, instead of hiding them from
-- the department or exposing them to a new department that reuses the name.
ALTER TABLE "StudentApplication" ALTER COLUMN "preferredDepartment" DROP NOT NULL;

-- Line up names that differ from their department only by letter case or
-- surrounding spaces. Skipped when two departments differ only by case.
UPDATE "StudentApplication" a
SET "preferredDepartment" = d."name"
FROM "Department" d
WHERE a."preferredDepartment" IS NOT NULL
  AND a."preferredDepartment" <> d."name"
  AND lower(trim(a."preferredDepartment")) = lower(d."name")
  AND (SELECT count(*) FROM "Department" d2 WHERE lower(d2."name") = lower(d."name")) = 1;

-- An application naming a department that no longer exists belongs to no
-- department: only admins see it, as when a department is deleted from now on.
UPDATE "StudentApplication" a
SET "preferredDepartment" = NULL
WHERE a."preferredDepartment" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "Department" d WHERE d."name" = a."preferredDepartment");

-- AddForeignKey
ALTER TABLE "StudentApplication" ADD CONSTRAINT "StudentApplication_preferredDepartment_fkey" FOREIGN KEY ("preferredDepartment") REFERENCES "Department"("name") ON DELETE SET NULL ON UPDATE CASCADE;

-- A public resubmission over a reviewed application waits for the applicant
-- to confirm it from the application email.
ALTER TABLE "StudentApplication" ADD COLUMN "pendingRevision" JSONB,
ADD COLUMN "pendingRevisionTokenHash" TEXT,
ADD COLUMN "pendingRevisionExpiresAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "StudentApplication_pendingRevisionTokenHash_key" ON "StudentApplication"("pendingRevisionTokenHash");

-- Refresh tokens remember why they were revoked and whether a replay of them
-- was already contained.
ALTER TABLE "RefreshToken" ADD COLUMN "rotatedAt" TIMESTAMP(3),
ADD COLUMN "reuseDetectedAt" TIMESTAMP(3);
