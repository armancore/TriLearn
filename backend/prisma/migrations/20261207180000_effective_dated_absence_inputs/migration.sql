-- Change stamps for the inputs of historical absence settlement. NULL means
-- unchanged since the column was added.
ALTER TABLE "Student" ADD COLUMN "cohortChangedAt" TIMESTAMP(3);
ALTER TABLE "Routine" ADD COLUMN "scheduleChangedAt" TIMESTAMP(3);

-- Set in the database so every way of changing these rows is covered.
CREATE OR REPLACE FUNCTION "trilearn_stamp_student_cohort_change"() RETURNS trigger AS $$
BEGIN
  IF NEW."semester" IS DISTINCT FROM OLD."semester"
    OR NEW."section" IS DISTINCT FROM OLD."section"
    OR NEW."department" IS DISTINCT FROM OLD."department"
    OR NEW."isGraduated" IS DISTINCT FROM OLD."isGraduated" THEN
    NEW."cohortChangedAt" := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Student_stamp_cohort_change"
  BEFORE UPDATE ON "Student"
  FOR EACH ROW EXECUTE FUNCTION "trilearn_stamp_student_cohort_change"();

CREATE OR REPLACE FUNCTION "trilearn_stamp_routine_schedule_change"() RETURNS trigger AS $$
BEGIN
  IF NEW."dayOfWeek" IS DISTINCT FROM OLD."dayOfWeek"
    OR NEW."startTime" IS DISTINCT FROM OLD."startTime"
    OR NEW."endTime" IS DISTINCT FROM OLD."endTime"
    OR NEW."subjectId" IS DISTINCT FROM OLD."subjectId"
    OR NEW."instructorId" IS DISTINCT FROM OLD."instructorId"
    OR NEW."semester" IS DISTINCT FROM OLD."semester"
    OR NEW."section" IS DISTINCT FROM OLD."section"
    OR NEW."department" IS DISTINCT FROM OLD."department" THEN
    NEW."scheduleChangedAt" := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Routine_stamp_schedule_change"
  BEFORE UPDATE ON "Routine"
  FOR EACH ROW EXECUTE FUNCTION "trilearn_stamp_routine_schedule_change"();
