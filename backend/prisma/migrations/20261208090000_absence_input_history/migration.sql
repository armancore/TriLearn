-- The change stamps only said that a record changed, so an earlier day had to
-- skip it. They are replaced by the earlier values themselves.
DROP TRIGGER IF EXISTS "Student_stamp_cohort_change" ON "Student";
DROP TRIGGER IF EXISTS "Routine_stamp_schedule_change" ON "Routine";
DROP FUNCTION IF EXISTS "trilearn_stamp_student_cohort_change"();
DROP FUNCTION IF EXISTS "trilearn_stamp_routine_schedule_change"();
ALTER TABLE "Student" DROP COLUMN IF EXISTS "cohortChangedAt";
ALTER TABLE "Routine" DROP COLUMN IF EXISTS "scheduleChangedAt";

CREATE TABLE "StudentCohortVersion" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "semester" INTEGER NOT NULL,
    "section" TEXT,
    "department" TEXT,
    "isGraduated" BOOLEAN NOT NULL,
    "replacedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StudentCohortVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "StudentCohortVersion_replacedAt_idx" ON "StudentCohortVersion"("replacedAt");

CREATE TABLE "UserStatusVersion" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "replacedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "UserStatusVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "UserStatusVersion_replacedAt_idx" ON "UserStatusVersion"("replacedAt");

CREATE TABLE "RoutineVersion" (
    "id" TEXT NOT NULL,
    "routineId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "instructorId" TEXT NOT NULL,
    "department" TEXT,
    "semester" INTEGER NOT NULL,
    "section" TEXT,
    "dayOfWeek" "DayOfWeek" NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "removed" BOOLEAN NOT NULL,
    "replacedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RoutineVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RoutineVersion_replacedAt_idx" ON "RoutineVersion"("replacedAt");

CREATE TABLE "SubjectEnrollmentRemoval" (
    "id" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "removedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SubjectEnrollmentRemoval_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SubjectEnrollmentRemoval_removedAt_idx" ON "SubjectEnrollmentRemoval"("removedAt");

-- Timestamps are written in UTC, as Prisma stores them, whatever the
-- session's time zone.

CREATE FUNCTION "trilearn_record_student_cohort_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "StudentCohortVersion" ("id", "studentId", "semester", "section", "department", "isGraduated", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."semester", OLD."section", OLD."department", OLD."isGraduated", now() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Student_record_cohort_version"
  AFTER UPDATE ON "Student"
  FOR EACH ROW
  WHEN (
    OLD."semester" IS DISTINCT FROM NEW."semester"
    OR OLD."section" IS DISTINCT FROM NEW."section"
    OR OLD."department" IS DISTINCT FROM NEW."department"
    OR OLD."isGraduated" IS DISTINCT FROM NEW."isGraduated"
  )
  EXECUTE FUNCTION "trilearn_record_student_cohort_version"();

CREATE FUNCTION "trilearn_record_user_status_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "UserStatusVersion" ("id", "userId", "isActive", "deletedAt", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."isActive", OLD."deletedAt", now() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "User_record_status_version"
  AFTER UPDATE ON "User"
  FOR EACH ROW
  WHEN (OLD."isActive" IS DISTINCT FROM NEW."isActive" OR OLD."deletedAt" IS DISTINCT FROM NEW."deletedAt")
  EXECUTE FUNCTION "trilearn_record_user_status_version"();

CREATE FUNCTION "trilearn_record_routine_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "RoutineVersion" ("id", "routineId", "subjectId", "instructorId", "department", "semester", "section", "dayOfWeek", "startTime", "endTime", "createdAt", "removed", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."subjectId", OLD."instructorId", OLD."department", OLD."semester", OLD."section", OLD."dayOfWeek", OLD."startTime", OLD."endTime", OLD."createdAt", TG_OP = 'DELETE', now() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Routine_record_version_on_update"
  AFTER UPDATE ON "Routine"
  FOR EACH ROW
  WHEN (
    OLD."dayOfWeek" IS DISTINCT FROM NEW."dayOfWeek"
    OR OLD."startTime" IS DISTINCT FROM NEW."startTime"
    OR OLD."endTime" IS DISTINCT FROM NEW."endTime"
    OR OLD."subjectId" IS DISTINCT FROM NEW."subjectId"
    OR OLD."instructorId" IS DISTINCT FROM NEW."instructorId"
    OR OLD."semester" IS DISTINCT FROM NEW."semester"
    OR OLD."section" IS DISTINCT FROM NEW."section"
    OR OLD."department" IS DISTINCT FROM NEW."department"
  )
  EXECUTE FUNCTION "trilearn_record_routine_version"();

CREATE TRIGGER "Routine_record_version_on_delete"
  AFTER DELETE ON "Routine"
  FOR EACH ROW
  EXECUTE FUNCTION "trilearn_record_routine_version"();

CREATE FUNCTION "trilearn_record_enrollment_removal"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "SubjectEnrollmentRemoval" ("id", "subjectId", "studentId", "createdAt", "removedAt")
  VALUES (gen_random_uuid()::text, OLD."subjectId", OLD."studentId", OLD."createdAt", now() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "SubjectEnrollment_record_removal"
  AFTER DELETE ON "SubjectEnrollment"
  FOR EACH ROW
  EXECUTE FUNCTION "trilearn_record_enrollment_removal"();
