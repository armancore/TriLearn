-- Students staff deliberately left off a subject's roster, so cohort
-- reconciliation does not enroll them again.
CREATE TABLE "SubjectEnrollmentExclusion" (
    "id" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubjectEnrollmentExclusion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubjectEnrollmentExclusion_subjectId_studentId_key" ON "SubjectEnrollmentExclusion"("subjectId", "studentId");
CREATE INDEX "SubjectEnrollmentExclusion_studentId_idx" ON "SubjectEnrollmentExclusion"("studentId");

ALTER TABLE "SubjectEnrollmentExclusion" ADD CONSTRAINT "SubjectEnrollmentExclusion_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SubjectEnrollmentExclusion" ADD CONSTRAINT "SubjectEnrollmentExclusion_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The last campus day whose absences are fully recorded, so a restart resumes
-- from there instead of from an in-memory guess.
CREATE TABLE "MaintenanceCheckpoint" (
    "key" TEXT NOT NULL,
    "value" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MaintenanceCheckpoint_pkey" PRIMARY KEY ("key")
);
