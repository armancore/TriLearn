-- One submission per student per assignment. Two overlapping requests could
-- both pass the existence check and create separately gradeable records.

-- Reconcile duplicates first: keep the graded one if any, otherwise the
-- latest, and remove the rest. Their uploaded files stay in storage.
DELETE FROM "Submission" s
USING (
  SELECT id,
         row_number() OVER (
           PARTITION BY "assignmentId", "studentId"
           ORDER BY ("obtainedMarks" IS NOT NULL) DESC, "submittedAt" DESC, id DESC
         ) AS position
  FROM "Submission"
) ranked
WHERE s.id = ranked.id
  AND ranked.position > 1;

-- CreateIndex
CREATE UNIQUE INDEX "Submission_assignmentId_studentId_key" ON "Submission"("assignmentId", "studentId");
