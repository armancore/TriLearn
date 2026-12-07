-- A history row records when the edit itself was made. now() is the start
-- of the editing transaction, so a transaction opened before campus
-- midnight that edited after it would place the edit on the earlier day.
-- clock_timestamp() is the time of the statement that made the edit.
--
-- Two versions of one record can still share a time. "seq" grows with every
-- row written, so versions of a record are ordered by (replacedAt, seq) and
-- the earliest one is always the same.

ALTER TABLE "StudentCohortVersion" ADD COLUMN "seq" BIGSERIAL NOT NULL;
ALTER TABLE "UserStatusVersion" ADD COLUMN "seq" BIGSERIAL NOT NULL;
ALTER TABLE "RoutineVersion" ADD COLUMN "seq" BIGSERIAL NOT NULL;
ALTER TABLE "GateScanWindowVersion" ADD COLUMN "seq" BIGSERIAL NOT NULL;
ALTER TABLE "AttendanceHolidayVersion" ADD COLUMN "seq" BIGSERIAL NOT NULL;

CREATE OR REPLACE FUNCTION "trilearn_record_student_cohort_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "StudentCohortVersion" ("id", "studentId", "semester", "section", "department", "isGraduated", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."semester", OLD."section", OLD."department", OLD."isGraduated", clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "trilearn_record_user_status_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "UserStatusVersion" ("id", "userId", "isActive", "deletedAt", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."isActive", OLD."deletedAt", clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "trilearn_record_routine_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "RoutineVersion" ("id", "routineId", "subjectId", "instructorId", "department", "semester", "section", "dayOfWeek", "startTime", "endTime", "createdAt", "removed", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."subjectId", OLD."instructorId", OLD."department", OLD."semester", OLD."section", OLD."dayOfWeek", OLD."startTime", OLD."endTime", OLD."createdAt", TG_OP = 'DELETE', clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "trilearn_record_enrollment_removal"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "SubjectEnrollmentRemoval" ("id", "subjectId", "studentId", "createdAt", "removedAt")
  VALUES (gen_random_uuid()::text, OLD."subjectId", OLD."studentId", OLD."createdAt", clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "trilearn_record_gate_window_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "GateScanWindowVersion" ("id", "windowId", "dayOfWeek", "startTime", "endTime", "allowedSemesters", "isActive", "createdAt", "removed", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."dayOfWeek", OLD."startTime", OLD."endTime", OLD."allowedSemesters", OLD."isActive", OLD."createdAt", TG_OP = 'DELETE', clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "trilearn_record_holiday_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "AttendanceHolidayVersion" ("id", "holidayId", "date", "title", "isActive", "createdAt", "removed", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."date", OLD."title", OLD."isActive", OLD."createdAt", TG_OP = 'DELETE', clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

