-- Notices and timetables name their department as text. Link them to the
-- department so a rename carries over to them, instead of hiding them from
-- the department or exposing them to a new department that reuses the name.

-- Line up names that differ from their department only by letter case or
-- surrounding spaces. Skipped when two departments differ only by case.
UPDATE "Notice" n
SET "targetDepartment" = d."name"
FROM "Department" d
WHERE n."targetDepartment" IS NOT NULL
  AND n."targetDepartment" <> d."name"
  AND lower(trim(n."targetDepartment")) = lower(d."name")
  AND (SELECT count(*) FROM "Department" d2 WHERE lower(d2."name") = lower(d."name")) = 1;

UPDATE "Routine" r
SET "department" = d."name"
FROM "Department" d
WHERE r."department" IS NOT NULL
  AND r."department" <> d."name"
  AND lower(trim(r."department")) = lower(d."name")
  AND (SELECT count(*) FROM "Department" d2 WHERE lower(d2."name") = lower(d."name")) = 1;

-- Any name that still matches no department must be fixed by hand. Clearing
-- it would widen the audience to everyone, so stop instead.
DO $$
DECLARE
  orphan_notices integer;
  orphan_routines integer;
BEGIN
  SELECT count(*) INTO orphan_notices FROM "Notice" n
  WHERE n."targetDepartment" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "Department" d WHERE d."name" = n."targetDepartment");
  SELECT count(*) INTO orphan_routines FROM "Routine" r
  WHERE r."department" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "Department" d WHERE d."name" = r."department");
  IF orphan_notices > 0 OR orphan_routines > 0 THEN
    RAISE EXCEPTION 'Cannot link notices and timetables to departments: % notice(s) and % timetable entr(ies) name a department that does not exist. Point them at an existing department, then deploy again.', orphan_notices, orphan_routines;
  END IF;
END $$;

-- AddForeignKey
ALTER TABLE "Notice" ADD CONSTRAINT "Notice_targetDepartment_fkey" FOREIGN KEY ("targetDepartment") REFERENCES "Department"("name") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Routine" ADD CONSTRAINT "Routine_department_fkey" FOREIGN KEY ("department") REFERENCES "Department"("name") ON DELETE RESTRICT ON UPDATE CASCADE;
