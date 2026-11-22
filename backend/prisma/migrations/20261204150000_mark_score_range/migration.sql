-- A score may not be negative or exceed the exam's total. NOT VALID keeps the
-- migration from failing on any existing out-of-range row (fix those, then run
-- ALTER TABLE "Mark" VALIDATE CONSTRAINT "Mark_obtainedMarks_range"), while
-- every new insert and update is checked.
ALTER TABLE "Mark"
  ADD CONSTRAINT "Mark_obtainedMarks_range"
  CHECK ("obtainedMarks" >= 0 AND "obtainedMarks" <= "totalMarks") NOT VALID;
