-- Settling an earlier campus day also needs the gate windows and holidays
-- as they were that day, not as they are now: a window disabled or deleted
-- since then must still count for that day. Their earlier values are kept
-- here, as for students, classes and enrollments.

CREATE TABLE "GateScanWindowVersion" (
    "id" TEXT NOT NULL,
    "windowId" TEXT NOT NULL,
    "dayOfWeek" "DayOfWeek" NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "allowedSemesters" INTEGER[],
    "isActive" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "removed" BOOLEAN NOT NULL,
    "replacedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GateScanWindowVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "GateScanWindowVersion_replacedAt_idx" ON "GateScanWindowVersion"("replacedAt");

CREATE TABLE "AttendanceHolidayVersion" (
    "id" TEXT NOT NULL,
    "holidayId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "title" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "removed" BOOLEAN NOT NULL,
    "replacedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AttendanceHolidayVersion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AttendanceHolidayVersion_replacedAt_idx" ON "AttendanceHolidayVersion"("replacedAt");

CREATE FUNCTION "trilearn_record_gate_window_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "GateScanWindowVersion" ("id", "windowId", "dayOfWeek", "startTime", "endTime", "allowedSemesters", "isActive", "createdAt", "removed", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."dayOfWeek", OLD."startTime", OLD."endTime", OLD."allowedSemesters", OLD."isActive", OLD."createdAt", TG_OP = 'DELETE', now() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "GateScanWindow_record_version_on_update"
  AFTER UPDATE ON "GateScanWindow"
  FOR EACH ROW
  WHEN (
    OLD."dayOfWeek" IS DISTINCT FROM NEW."dayOfWeek"
    OR OLD."startTime" IS DISTINCT FROM NEW."startTime"
    OR OLD."endTime" IS DISTINCT FROM NEW."endTime"
    OR OLD."allowedSemesters" IS DISTINCT FROM NEW."allowedSemesters"
    OR OLD."isActive" IS DISTINCT FROM NEW."isActive"
  )
  EXECUTE FUNCTION "trilearn_record_gate_window_version"();

CREATE TRIGGER "GateScanWindow_record_version_on_delete"
  AFTER DELETE ON "GateScanWindow"
  FOR EACH ROW
  EXECUTE FUNCTION "trilearn_record_gate_window_version"();

CREATE FUNCTION "trilearn_record_holiday_version"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "AttendanceHolidayVersion" ("id", "holidayId", "date", "title", "isActive", "createdAt", "removed", "replacedAt")
  VALUES (gen_random_uuid()::text, OLD."id", OLD."date", OLD."title", OLD."isActive", OLD."createdAt", TG_OP = 'DELETE', now() AT TIME ZONE 'UTC');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AttendanceHoliday_record_version_on_update"
  AFTER UPDATE ON "AttendanceHoliday"
  FOR EACH ROW
  WHEN (OLD."date" IS DISTINCT FROM NEW."date" OR OLD."isActive" IS DISTINCT FROM NEW."isActive")
  EXECUTE FUNCTION "trilearn_record_holiday_version"();

CREATE TRIGGER "AttendanceHoliday_record_version_on_delete"
  AFTER DELETE ON "AttendanceHoliday"
  FOR EACH ROW
  EXECUTE FUNCTION "trilearn_record_holiday_version"();
